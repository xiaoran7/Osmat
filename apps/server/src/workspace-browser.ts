/**
 * Osmat v2.4.0 — Registered Multi-Workspace Browser & Safe File Preview (`workspace-browser.ts`).
 * - Strictly confines `/v1/workspaces/files` reads to explicitly registered workspaces (blocks arbitrary host reads)
 * - Enforces `realpathSync` containment (blocks symlink escape) and bounded chunk reads (blocks large-file OOM)
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, relative, resolve } from 'node:path';
import type {
  WorkspaceBrowseEntry,
  WorkspaceBrowseResult,
  WorkspaceDirectoryEntry,
  WorkspaceTreeFileItem,
} from '@osmat/protocol';
import {
  canonicalizeSegment,
  expandHomeDir,
  FORBIDDEN_PATH_SEGMENTS,
  hasForbiddenPathSegment,
  hasInvalidPathChars,
  IGNORED_TREE_DIRS,
  isAbsoluteWorkspacePath,
  isFilesystemRootPath,
  isPathInsideRoot,
  isProtectedSystemPath,
  isSensitivePreviewFile,
  makeWorkspaceId,
  safeLstat,
  safeRealpath,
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

function readFastGitHeadAndOrigin(cwd: string): { isGitRepo: boolean; branch?: string; repoName?: string } {
  const dotGit = join(cwd, '.git');
  if (!existsSync(dotGit)) return { isGitRepo: false };
  try {
    const st = statSync(dotGit);
    let gitDir = dotGit;
    if (st.isFile()) {
      const ptr = readFileSync(dotGit, 'utf8').trim();
      if (ptr.startsWith('gitdir:')) {
        gitDir = resolve(cwd, ptr.slice(7).trim());
      }
    }
    let branch: string | undefined;
    const headPath = join(gitDir, 'HEAD');
    if (existsSync(headPath)) {
      const head = readFileSync(headPath, 'utf8').trim();
      if (head.startsWith('ref: refs/heads/')) branch = head.slice('ref: refs/heads/'.length).trim() || undefined;
      else if (head.length >= 7) branch = head.slice(0, 7);
    }
    let repoName: string | undefined;
    let cfgPath = join(gitDir, 'config');
    if (!existsSync(cfgPath)) {
      const commonDirFile = join(gitDir, 'commondir');
      if (existsSync(commonDirFile)) {
        const commonRel = readFileSync(commonDirFile, 'utf8').trim();
        if (commonRel) cfgPath = join(resolve(gitDir, commonRel), 'config');
      }
    }
    if (existsSync(cfgPath)) {
      const cfgText = readFileSync(cfgPath, 'utf8');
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

  const fast = readFastGitHeadAndOrigin(cwd);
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

async function mapWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
}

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
  private readonly realPathCache = new Map<string, string>();
  private cachedWorkspaceList: { at: number; list: WorkspaceDirectoryEntry[] } | null = null;

  constructor(options: { defaultWorkspaceRoot: string; dataDir?: string | null }) {
    this.defaultWorkspaceRoot = resolve(options.defaultWorkspaceRoot);
    this.protectedDataDir = options.dataDir?.trim() ? resolve(options.dataDir.trim()) : null;
    this.protectedDataDirReal = this.protectedDataDir ? (safeRealpath(this.protectedDataDir) ?? this.protectedDataDir) : null;
    this.workspacesFile = this.protectedDataDir ? join(this.protectedDataDir, 'product-workspaces.json') : null;
    this.loadSeedWorkspaces();
  }

  private isInsideProtectedDataDir(candidatePath: string, skipRealpath = false): boolean {
    if (!this.protectedDataDir) return false;
    const abs = resolve(candidatePath);
    if (isPathInsideRoot(this.protectedDataDir, abs)) return true;
    if (this.protectedDataDirReal && isPathInsideRoot(this.protectedDataDirReal, abs)) return true;
    if (skipRealpath) return false;
    const realCand = safeRealpath(abs);
    return Boolean(this.protectedDataDirReal && realCand && isPathInsideRoot(this.protectedDataDirReal, realCand));
  }

  private loadSeedWorkspaces(): void {
    this.registerWorkspaceSync(this.defaultWorkspaceRoot);
    const parent = dirname(this.defaultWorkspaceRoot);
    if (parent && parent !== this.defaultWorkspaceRoot && existsSync(join(parent, '.git'))) {
      this.registerWorkspaceSync(parent);
    }
    if (this.workspacesFile && existsSync(this.workspacesFile)) {
      try {
        const saved = JSON.parse(readFileSync(this.workspacesFile, 'utf8')) as string[];
        if (Array.isArray(saved)) {
          for (const p of saved) {
            if (typeof p === 'string' && p.trim() && !hasForbiddenPathSegment(p) && !this.isInsideProtectedDataDir(p)) {
              this.registerWorkspaceSync(p);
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

  private registerWorkspaceSync(rawPath: string): WorkspaceDirectoryEntry {
    const abs = resolve(rawPath.trim());
    const id = makeWorkspaceId(abs);
    const exists = existsSync(abs);
    const entry: WorkspaceDirectoryEntry = {
      id,
      path: abs,
      label: basename(abs) || abs,
      exists,
    };
    this.workspaces.set(id, entry);
    return entry;
  }

  private getCachedRealPath(absPath: string): string | null {
    const cached = this.realPathCache.get(absPath);
    if (cached !== undefined) return cached;
    const real = safeRealpath(absPath);
    if (real) this.realPathCache.set(absPath, real);
    return real;
  }

  public isProtectedWorkspacePath(candidatePath: string, allowFilesystemRoot = false): boolean {
    const abs = resolve(candidatePath);
    if (!allowFilesystemRoot && isFilesystemRootPath(abs)) return true;
    if (hasForbiddenPathSegment(abs) || isProtectedSystemPath(abs) || this.isInsideProtectedDataDir(abs, true)) {
      return true;
    }
    const realCand = safeRealpath(abs);
    if (realCand) {
      if (!allowFilesystemRoot && isFilesystemRootPath(realCand)) return true;
      if (hasForbiddenPathSegment(realCand) || isProtectedSystemPath(realCand) || this.isInsideProtectedDataDir(realCand, true)) {
        return true;
      }
    }
    return false;
  }

  public getWorkspacesSnapshot(): WorkspaceDirectoryEntry[] {
    const list = Array.from(this.workspaces.values()).map((ws) => {
      const cached = gitMetaCache.get(ws.path);
      const clone: WorkspaceDirectoryEntry = { ...ws };
      if (cached) applyGitMeta(clone, cached.meta);
      return clone;
    });
    return list;
  }

  private upsertCachedWorkspaceList(entry: WorkspaceDirectoryEntry): void {
    if (!this.cachedWorkspaceList) return;
    const snapshot = { ...entry };
    const idx = this.cachedWorkspaceList.list.findIndex((w) => w.id === snapshot.id);
    if (idx === -1) {
      this.cachedWorkspaceList.list.push(snapshot);
    } else {
      this.cachedWorkspaceList.list[idx] = snapshot;
    }
  }

  public async listWorkspaces(forceRefresh = false): Promise<WorkspaceDirectoryEntry[]> {
    const now = Date.now();
    if (!forceRefresh && this.cachedWorkspaceList && now - this.cachedWorkspaceList.at < 5_000) {
      return this.cachedWorkspaceList.list.map((w) => ({ ...w }));
    }
    const list = Array.from(this.workspaces.values());
    await mapWithConcurrency(list, GIT_PROBE_CONCURRENCY, async (ws) => {
      ws.exists = existsSync(ws.path);
      if (ws.exists) {
        applyGitMeta(ws, await readWorkspaceGitMetadata(ws.path, forceRefresh));
      } else {
        applyGitMeta(ws, { isGitRepo: false });
      }
    });
    const cloned = list.map((w) => ({ ...w }));
    this.cachedWorkspaceList = { at: Date.now(), list: cloned };
    return cloned.map((w) => ({ ...w }));
  }

  public async getWorkspaceGitInfo(pathOrId?: string, forceRefresh = false): Promise<WorkspaceDirectoryEntry | null> {
    const resolved = this.resolveRegisteredWorkspacePath(pathOrId);
    if (!resolved || !existsSync(resolved)) return null;
    const entry = this.registerWorkspaceSync(resolved);
    applyGitMeta(entry, await readWorkspaceGitMetadata(resolved, forceRefresh));
    this.upsertCachedWorkspaceList(entry);
    return { ...entry };
  }

  private findNearestExistingAncestor(absPath: string): string | null {
    let cursor = absPath;
    for (let depth = 0; depth < 64; depth += 1) {
      if (safeLstat(cursor) !== null) return cursor;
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
    if (hasInvalidPathChars(expanded)) {
      return { ok: false, created: false, error: 'invalid_workspace_path', message: '目录路径包含非法字符或不支持的网络路径。' };
    }
    if (!isAbsoluteWorkspacePath(expanded)) {
      return { ok: false, created: false, error: 'relative_workspace_path', message: '请输入绝对路径（例如 /path/to/project 或 ~/project）。' };
    }
    const abs = resolve(expanded);
    if (isFilesystemRootPath(abs) || hasForbiddenPathSegment(abs) || isProtectedSystemPath(abs) || this.isInsideProtectedDataDir(abs, true)) {
      return { ok: false, created: false, error: 'forbidden_workspace_path', message: '该目录属于受保护路径，禁止作为工作区。' };
    }

    let created = false;
    const targetLstat = safeLstat(abs);
    if (targetLstat) {
      if (targetLstat.isSymbolicLink() && !existsSync(abs)) {
        return { ok: false, created: false, error: 'broken_symlink', message: '目标路径是失效的符号链接，无法打开或创建目录。' };
      }
      try {
        if (!statSync(abs).isDirectory()) {
          return { ok: false, created: false, error: 'workspace_path_is_file', message: '所选路径是文件而非文件夹。' };
        }
      } catch {
        return { ok: false, created: false, error: 'invalid_workspace_path', message: '目录不可读取，请检查访问权限。' };
      }
    } else {
      const root = parse(abs).root;
      if (process.platform === 'win32' && root && !existsSync(root)) {
        return { ok: false, created: false, error: 'drive_not_found', message: `磁盘根目录不存在：${root}` };
      }
      const ancestor = this.findNearestExistingAncestor(abs);
      if (!ancestor) {
        return { ok: false, created: false, error: 'invalid_workspace_path', message: '无法定位可用的上级目录来创建该路径。' };
      }
      const ancestorLstat = safeLstat(ancestor);
      if (ancestorLstat?.isSymbolicLink() && !existsSync(ancestor)) {
        return { ok: false, created: false, error: 'broken_symlink', message: '上级路径包含失效的符号链接，无法自动创建目录。' };
      }
      try {
        if (!statSync(ancestor).isDirectory()) {
          return { ok: false, created: false, error: 'workspace_ancestor_is_file', message: '上级路径不是文件夹，无法自动创建目录。' };
        }
      } catch {
        return { ok: false, created: false, error: 'invalid_workspace_path', message: '上级目录不可读取，无法自动创建目录。' };
      }
      const realAncestor = safeRealpath(ancestor);
      if (!realAncestor || hasForbiddenPathSegment(realAncestor) || isProtectedSystemPath(realAncestor) || this.isInsideProtectedDataDir(realAncestor, true)) {
        return { ok: false, created: false, error: 'forbidden_workspace_path', message: '目标路径位于受保护目录下，禁止自动创建。' };
      }
      try {
        mkdirSync(abs, { recursive: true });
        created = true;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return { ok: false, created: false, error: 'workspace_create_failed', message: `自动创建目录失败：${detail}` };
      }
    }

    const realAbs = safeRealpath(abs);
    if (!realAbs || isFilesystemRootPath(realAbs) || hasForbiddenPathSegment(realAbs) || isProtectedSystemPath(realAbs) || this.isInsideProtectedDataDir(realAbs, true)) {
      return { ok: false, created: false, error: 'forbidden_workspace_path', message: '该目录解析后落入受保护路径，禁止选择。' };
    }
    const entry = this.registerWorkspaceSync(abs);
    applyGitMeta(entry, await readWorkspaceGitMetadata(abs, true));
    this.upsertCachedWorkspaceList(entry);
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
    const byId = this.workspaces.get(clean);
    if (byId && existsSync(byId.path)) return byId.path;

    const abs = resolve(clean);
    const candidateReal = this.getCachedRealPath(abs);
    const normAbs = process.platform === 'win32' ? abs.toLowerCase() : abs;
    for (const ws of this.workspaces.values()) {
      const wsNorm = process.platform === 'win32' ? ws.path.toLowerCase() : ws.path;
      if (wsNorm === normAbs && existsSync(ws.path)) return ws.path;
      if (candidateReal) {
        const wsReal = this.getCachedRealPath(ws.path);
        if (wsReal && isPathInsideRoot(wsReal, candidateReal) && isPathInsideRoot(candidateReal, wsReal)) {
          return ws.path;
        }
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
    const candidateReal = this.getCachedRealPath(resolve(candidateDir.trim()));
    if (!candidateReal) return null;
    let bestMatch: string | null = null;
    for (const ws of this.workspaces.values()) {
      const wsReal = this.getCachedRealPath(ws.path);
      if (wsReal && isPathInsideRoot(wsReal, candidateReal)) {
        if (!bestMatch || ws.path.length > bestMatch.length) bestMatch = ws.path;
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

  public browseDirectory(rawPath?: string): WorkspaceBrowseResult {
    const home = homedir();
    const roots: string[] = [];
    if (process.platform === 'win32') {
      for (const letter of ['C', 'D', 'E', 'F']) {
        const drive = `${letter}:\\`;
        if (existsSync(drive)) roots.push(drive);
      }
    } else {
      roots.push('/');
    }
    if (existsSync(home) && !roots.includes(home)) roots.unshift(home);

    const fail = (error: string, message: string): WorkspaceBrowseResult => ({
      ok: false, error, message, currentPath: '', parentPath: null, roots, entries: [],
    });

    let safeCurrent = this.defaultWorkspaceRoot;
    const trimmed = rawPath?.trim() ?? '';
    if (trimmed) {
      const expanded = expandHomeDir(trimmed);
      if (hasInvalidPathChars(expanded)) {
        return fail('invalid_workspace_path', '目录路径包含非法字符或不支持的网络路径。');
      }
      if (!isAbsoluteWorkspacePath(expanded)) {
        return fail('relative_workspace_path', '浏览路径必须为绝对路径（支持 ~ 开头）。');
      }
      const target = resolve(expanded);
      if (this.isProtectedWorkspacePath(target, true)) {
        return fail('forbidden_workspace_path', '该目录属于受保护路径，禁止浏览。');
      }
      const lst = safeLstat(target);
      if (!lst) {
        return fail('path_not_found', '目录不存在或无法访问。');
      }
      if (lst.isSymbolicLink() && !existsSync(target)) {
        return fail('broken_symlink', '目标路径是失效的符号链接，无法浏览。');
      }
      try {
        if (!statSync(target).isDirectory()) {
          return fail('workspace_path_is_file', '所选路径是文件而非文件夹。');
        }
      } catch {
        return fail('permission_denied', '目录不可读取，请检查访问权限。');
      }
      safeCurrent = target;
    } else {
      const fallbackParent = dirname(this.defaultWorkspaceRoot);
      try {
        if (!this.isProtectedWorkspacePath(fallbackParent, true) && statSync(fallbackParent).isDirectory()) {
          safeCurrent = fallbackParent;
        }
      } catch { /* fall back to defaultWorkspaceRoot */ }
    }

    const parsed = parse(safeCurrent);
    const parentPath = safeCurrent !== parsed.root ? dirname(safeCurrent) : null;

    const entries: WorkspaceBrowseEntry[] = [];
    try {
      const dirents = readdirSync(safeCurrent, { withFileTypes: true });
      for (const d of dirents) {
        if (!d.isDirectory() || d.name.startsWith('$') || d.name === 'System Volume Information') continue;
        if (d.name === 'node_modules' || FORBIDDEN_PATH_SEGMENTS.has(canonicalizeSegment(d.name)) || d.name === 'target') continue;
        const full = join(safeCurrent, d.name);
        if (this.isProtectedWorkspacePath(full, false)) continue;
        let hasChildren = false;
        const isGitRepo = existsSync(join(full, '.git'));
        try {
          hasChildren = readdirSync(full, { withFileTypes: true }).some((c) => c.isDirectory() && !c.name.startsWith('.'));
        } catch { /* ignore */ }
        entries.push({ name: d.name, path: full, hasChildren, ...(isGitRepo ? { isGitRepo: true } : {}) });
        if (entries.length >= 80) break;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      if (trimmed) {
        return fail('permission_denied', '目录不可读取，请检查访问权限。');
      }
    }

    return { ok: true, currentPath: safeCurrent, parentPath, roots, entries };
  }

  public listWorkspaceFiles(
    workspacePath?: string,
    subPath?: string,
    recursive = false,
  ): { ok: boolean; error?: string; workspacePath?: string; files: WorkspaceTreeFileItem[] } {
    const root = this.resolveRegisteredWorkspacePath(workspacePath);
    if (!root) {
      return { ok: false, error: 'workspace_not_registered', files: [] };
    }
    const realRoot = this.getCachedRealPath(root);
    if (!realRoot) return { ok: true, workspacePath: root, files: [] };

    const rel = (subPath ?? '').replace(/^[/\\]+/, '');
    if (rel && hasForbiddenPathSegment(rel)) {
      return { ok: false, error: 'forbidden_path', files: [] };
    }
    const target = rel ? resolve(root, rel) : root;
    const realTarget = rel ? safeRealpath(target) : realRoot;
    if (!realTarget || !isPathInsideRoot(realRoot, realTarget) || !statSync(realTarget).isDirectory()) {
      return { ok: true, workspacePath: root, files: [] };
    }
    if (rel && (hasForbiddenPathSegment(relative(realRoot, realTarget)) || this.isInsideProtectedDataDir(realTarget))) {
      return { ok: false, error: 'forbidden_path', files: [] };
    }

    const items: WorkspaceTreeFileItem[] = [];
    const maxItems = recursive ? 400 : 120;
    const maxDepth = recursive ? 5 : 0;
    const visitedDirs = new Set<string>([realTarget]);
    const queue: Array<{ dir: string; prefix: string; depth: number }> = [
      { dir: realTarget, prefix: realTarget === realRoot ? '' : `${relative(realRoot, realTarget).replace(/\\/g, '/')}/`, depth: 0 },
    ];

    while (queue.length > 0 && items.length < maxItems) {
      const curr = queue.shift()!;
      try {
        const dirents = readdirSync(curr.dir, { withFileTypes: true });
        const candidates: Array<{ name: string; isDir: boolean; isSymlink: boolean }> = [];
        for (let i = 0; i < dirents.length; i += 1) {
          const ent = dirents[i]!;
          const canonName = canonicalizeSegment(ent.name);
          if (IGNORED_TREE_DIRS.has(ent.name) || IGNORED_TREE_DIRS.has(canonName) || FORBIDDEN_PATH_SEGMENTS.has(canonName)) continue;
          candidates.push({ name: ent.name, isDir: ent.isDirectory(), isSymlink: ent.isSymbolicLink() });
        }
        candidates.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

        for (let i = 0; i < candidates.length && items.length < maxItems; i += 1) {
          const cand = candidates[i]!;
          const full = join(curr.dir, cand.name);
          if (this.isInsideProtectedDataDir(full)) continue;
          let st;
          try { st = statSync(full); } catch { continue; }
          let itemRel: string;
          let childRealDir = full;
          if (cand.isSymlink) {
            const entReal = safeRealpath(full);
            if (!entReal || !isPathInsideRoot(realRoot, entReal) || this.isInsideProtectedDataDir(entReal)) continue;
            itemRel = relative(realRoot, entReal).replace(/\\/g, '/');
            if (hasForbiddenPathSegment(itemRel)) continue;
            childRealDir = entReal;
          } else {
            itemRel = curr.prefix + cand.name;
          }
          const isDir = st.isDirectory();
          items.push({
            path: itemRel,
            name: cand.name,
            isDir,
            sizeBytes: isDir ? 0 : st.size,
            updatedAt: st.mtime.toISOString(),
          });
          if (recursive && isDir && curr.depth < maxDepth && !visitedDirs.has(childRealDir)) {
            visitedDirs.add(childRealDir);
            queue.push({ dir: childRealDir, prefix: `${itemRel}/`, depth: curr.depth + 1 });
          }
        }
      } catch { /* ignore */ }
    }
    return { ok: true, workspacePath: root, files: items };
  }

  public readWorkspaceFilePreview(
    workspacePath: string | undefined,
    relFile: string,
  ): { ok: boolean; status: number; error?: string; path: string; content: string; truncated: boolean } {
    const root = this.resolveRegisteredWorkspacePath(workspacePath);
    const clean = relFile.replace(/^[/\\]+/, '');
    if (!root) {
      return { ok: false, status: 403, error: 'workspace_not_registered', path: clean, content: '未注册的工作区目录，已拦截读取', truncated: false };
    }
    const realRoot = safeRealpath(root);
    if (!realRoot) {
      return { ok: false, status: 404, error: 'workspace_missing', path: clean, content: '工作区目录不存在', truncated: false };
    }
    if (hasForbiddenPathSegment(clean) || isSensitivePreviewFile(clean)) {
      return { ok: false, status: 403, error: 'forbidden_path', path: clean, content: '敏感文件或目录已拦截读取', truncated: false };
    }
    const target = resolve(root, clean);
    if (this.isInsideProtectedDataDir(target)) {
      return { ok: false, status: 403, error: 'forbidden_path', path: clean, content: '敏感数据目录已拦截读取', truncated: false };
    }
    const realTarget = safeRealpath(target);
    if (!realTarget || !isPathInsideRoot(realRoot, realTarget)) {
      return { ok: false, status: 403, error: 'forbidden_path', path: clean, content: '越界路径已拦截', truncated: false };
    }
    if (
      hasForbiddenPathSegment(relative(realRoot, realTarget)) ||
      isSensitivePreviewFile(realTarget) ||
      this.isInsideProtectedDataDir(realTarget)
    ) {
      return { ok: false, status: 403, error: 'forbidden_path', path: clean, content: '敏感文件或目录已拦截读取', truncated: false };
    }
    let st;
    try {
      st = statSync(realTarget);
    } catch {
      return { ok: false, status: 404, error: 'not_found', path: clean, content: '文件不存在', truncated: false };
    }
    if (!st.isFile()) {
      return { ok: false, status: 404, error: 'not_found', path: clean, content: '文件不存在', truncated: false };
    }

    const bytesToRead = Math.min(st.size, MAX_PREVIEW_BYTES);
    const buf = Buffer.alloc(bytesToRead);
    let bytesRead = 0;
    const fd = openSync(realTarget, 'r');
    try {
      if (bytesToRead > 0) bytesRead = readSync(fd, buf, 0, bytesToRead, 0);
    } finally {
      closeSync(fd);
    }
    const slice = buf.subarray(0, bytesRead);
    if (slice.includes(0)) {
      return { ok: false, status: 415, error: 'binary_file', path: clean.replace(/\\/g, '/'), content: '暂不支持预览二进制文件', truncated: false };
    }
    const raw = slice.toString('utf8');
    const truncated = st.size > MAX_PREVIEW_BYTES || raw.length > MAX_PREVIEW_CHARS;
    return {
      ok: true,
      status: 200,
      path: clean.replace(/\\/g, '/'),
      content: raw.length > MAX_PREVIEW_CHARS ? `${raw.slice(0, MAX_PREVIEW_CHARS)}\n… (已截断)` : truncated ? `${raw}\n… (已截断)` : raw,
      truncated,
    };
  }
}
