/**
 * Osmat v2.4.0 — Registered Multi-Workspace Browser & Safe File Preview (`workspace-browser.ts`).
 * - Strictly confines `/v1/workspaces/files` reads to explicitly registered workspaces (blocks arbitrary host reads)
 * - Enforces `realpath` containment (blocks symlink escape) and bounded chunk reads (blocks large-file OOM)
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import type {
  WorkspaceBrowseEntry,
  WorkspaceBrowseResult,
  WorkspaceDirectoryEntry,
  WorkspaceTreeFileItem,
} from '@osmat/protocol';
import { isDirectoryAsync, mapWithConcurrency, pathExists, safeRealpath, safeRealpathAsync } from './workspace-fs-helpers.js';

const MAX_PREVIEW_BYTES = 64 * 1024;
const MAX_PREVIEW_CHARS = 24_000;
const FORBIDDEN_PATH_SEGMENTS = new Set(['.git', '.osmat', '.osmat-data', '.ssh']);
const IGNORED_TREE_DIRS = new Set(['node_modules', '.git', '.ssh', 'target', 'dist', 'build', '.gradle', '.osmat', '.osmat-data']);
const SENSITIVE_PREVIEW_BASENAMES: readonly RegExp[] = [
  /^(?:\.env(?:\..+)?|.+\.env)$/i,
  /^\.dev\.vars(?:\..+)?$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519|ed25519_sk)$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i,
  /^(?:\.npmrc|\.pypirc|\.netrc|_netrc|\.git-credentials|keystore\.properties)$/i,
  /^(?:google-services\.json|GoogleService-Info\.plist|fcm-service-account.*\.json|.*firebase-adminsdk.*\.json|service-account.*\.json)$/i,
];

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

function hasForbiddenPathSegment(rawPath: string): boolean {
  if (!rawPath) return false;
  if (hasNtfsAdsColon(rawPath)) return true;
  const parts = rawPath.split(/[/\\]+/);
  for (let i = 0; i < parts.length; i += 1) {
    const seg = canonicalizeSegment(parts[i]!);
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) return true;
  }
  return false;
}

function isSensitivePreviewFile(filePath: string): boolean {
  const leaf = basename(filePath).trim().replace(/[. ]+$/, '');
  return Boolean(leaf) && SENSITIVE_PREVIEW_BASENAMES.some((re) => re.test(leaf));
}

function makeWorkspaceId(absPath: string): string {
  const clean = resolve(absPath);
  const slug = (basename(clean) || 'root').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 24).toLowerCase();
  const hash = createHash('sha256').update(clean.toLowerCase()).digest('hex').slice(0, 12);
  return `ws-${slug}-${hash}`;
}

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

function isPathInsideRoot(realRoot: string, realTarget: string): boolean {
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = relative(normRoot, normTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export interface WorkspaceSelectOutcome {
  ok: boolean;
  created: boolean;
  workspace?: WorkspaceDirectoryEntry;
  error?: string;
  message?: string;
}

function expandHomeDir(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function hasInvalidPathChars(absPath: string): boolean {
  if (absPath.includes('\0')) return true;
  if (process.platform === 'win32') {
    if (/^\\\\/.test(absPath) || /^\/\//.test(absPath)) return true;
    const root = parse(absPath).root;
    const rest = root ? absPath.slice(root.length) : absPath;
    if (/[<>"|?*\x00-\x1f]/.test(rest)) return true;
  }
  return false;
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

  private async isInsideProtectedDataDirAsync(candidatePath: string, skipRealpath = false): Promise<boolean> {
    if (!this.protectedDataDir) return false;
    const abs = resolve(candidatePath);
    if (isPathInsideRoot(this.protectedDataDir, abs)) return true;
    if (this.protectedDataDirReal && isPathInsideRoot(this.protectedDataDirReal, abs)) return true;
    if (skipRealpath) return false;
    const realCand = await safeRealpathAsync(abs);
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

  private async getCachedRealPathAsync(absPath: string): Promise<string | null> {
    const cached = this.realPathCache.get(absPath);
    if (cached !== undefined) return cached;
    const real = await safeRealpathAsync(absPath);
    if (real) this.realPathCache.set(absPath, real);
    return real;
  }

  public async listWorkspaces(forceRefresh = false): Promise<WorkspaceDirectoryEntry[]> {
    const now = Date.now();
    if (!forceRefresh && this.cachedWorkspaceList && now - this.cachedWorkspaceList.at < 5_000) {
      return this.cachedWorkspaceList.list.map((w) => ({ ...w }));
    }
    const list = Array.from(this.workspaces.values());
    await mapWithConcurrency(list, GIT_PROBE_CONCURRENCY, async (ws) => {
      ws.exists = await pathExists(ws.path);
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
    this.cachedWorkspaceList = null;
    return { ...entry };
  }

  private findNearestExistingAncestor(absPath: string): string | null {
    let cursor = absPath;
    for (let depth = 0; depth < 64; depth += 1) {
      if (existsSync(cursor)) return cursor;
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
    const abs = resolve(expanded);
    if (hasForbiddenPathSegment(abs) || this.isInsideProtectedDataDir(abs, true)) {
      return { ok: false, created: false, error: 'forbidden_workspace_path', message: '该目录属于受保护路径，禁止作为工作区。' };
    }

    let created = false;
    if (existsSync(abs)) {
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
      try {
        if (!statSync(ancestor).isDirectory()) {
          return { ok: false, created: false, error: 'workspace_ancestor_is_file', message: '上级路径不是文件夹，无法自动创建目录。' };
        }
      } catch {
        return { ok: false, created: false, error: 'invalid_workspace_path', message: '上级目录不可读取，无法自动创建目录。' };
      }
      const realAncestor = safeRealpath(ancestor);
      if (!realAncestor || hasForbiddenPathSegment(realAncestor) || this.isInsideProtectedDataDir(realAncestor, true)) {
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
    if (!realAbs || hasForbiddenPathSegment(realAbs) || this.isInsideProtectedDataDir(realAbs, true)) {
      return { ok: false, created: false, error: 'forbidden_workspace_path', message: '该目录解析后落入受保护路径，禁止选择。' };
    }
    const entry = this.registerWorkspaceSync(abs);
    applyGitMeta(entry, await readWorkspaceGitMetadata(abs, true));
    this.cachedWorkspaceList = null;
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

  public async resolveRegisteredWorkspacePathAsync(pathOrId?: string): Promise<string | null> {
    if (!pathOrId?.trim()) return this.defaultWorkspaceRoot;
    const clean = pathOrId.trim();
    const byId = this.workspaces.get(clean);
    if (byId && (await pathExists(byId.path))) return byId.path;

    const abs = resolve(clean);
    const candidateReal = await this.getCachedRealPathAsync(abs);
    const normAbs = process.platform === 'win32' ? abs.toLowerCase() : abs;
    for (const ws of this.workspaces.values()) {
      const wsNorm = process.platform === 'win32' ? ws.path.toLowerCase() : ws.path;
      if (wsNorm === normAbs && (await pathExists(ws.path))) return ws.path;
      if (candidateReal) {
        const wsReal = await this.getCachedRealPathAsync(ws.path);
        if (wsReal && isPathInsideRoot(wsReal, candidateReal) && isPathInsideRoot(candidateReal, wsReal)) {
          return ws.path;
        }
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

    const target = rawPath?.trim() ? resolve(rawPath.trim()) : dirname(this.defaultWorkspaceRoot);
    const safeCurrent = (await isDirectoryAsync(target)) ? target : this.defaultWorkspaceRoot;
    const parsed = parse(safeCurrent);
    const parentPath = safeCurrent !== parsed.root ? dirname(safeCurrent) : null;

    const entries: WorkspaceBrowseEntry[] = [];
    try {
      const dirents = await readdir(safeCurrent, { withFileTypes: true });
      const candidates = dirents.filter((d) => {
        if (!d.isDirectory() || d.name.startsWith('$') || d.name === 'System Volume Information') return false;
        if (d.name === 'node_modules' || FORBIDDEN_PATH_SEGMENTS.has(d.name.toLowerCase()) || d.name === 'target') return false;
        return true;
      });
      let cursor = 0;
      while (cursor < candidates.length && entries.length < 80) {
        const slice = candidates.slice(cursor, cursor + (80 - entries.length));
        cursor += slice.length;
        const probed = new Array<WorkspaceBrowseEntry | null>(slice.length).fill(null);
        await mapWithConcurrency(slice, BROWSE_PROBE_CONCURRENCY, async (d, idx) => {
          const full = join(safeCurrent, d.name);
          if (await this.isInsideProtectedDataDirAsync(full)) return;
          const [isGitRepo, hasChildren] = await Promise.all([
            pathExists(join(full, '.git')),
            readdir(full, { withFileTypes: true })
              .then((kids) => kids.some((c) => c.isDirectory() && !c.name.startsWith('.')))
              .catch(() => false),
          ]);
          probed[idx] = { name: d.name, path: full, hasChildren, ...(isGitRepo ? { isGitRepo: true } : {}) };
        });
        for (const item of probed) {
          if (item && entries.length < 80) entries.push(item);
        }
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
    } catch { /* ignore */ }

    return { ok: true, currentPath: safeCurrent, parentPath, roots, entries };
  }

  public async listWorkspaceFiles(
    workspacePath?: string,
    subPath?: string,
    recursive = false,
  ): Promise<{ ok: boolean; error?: string; workspacePath?: string; files: WorkspaceTreeFileItem[] }> {
    const root = await this.resolveRegisteredWorkspacePathAsync(workspacePath);
    if (!root) {
      return { ok: false, error: 'workspace_not_registered', files: [] };
    }
    const realRoot = await this.getCachedRealPathAsync(root);
    if (!realRoot) return { ok: true, workspacePath: root, files: [] };

    const rel = (subPath ?? '').replace(/^[/\\]+/, '');
    if (rel && hasForbiddenPathSegment(rel)) {
      return { ok: false, error: 'forbidden_path', files: [] };
    }
    const target = rel ? resolve(root, rel) : root;
    const realTarget = rel ? await safeRealpathAsync(target) : realRoot;
    if (!realTarget || !isPathInsideRoot(realRoot, realTarget) || !(await isDirectoryAsync(realTarget))) {
      return { ok: true, workspacePath: root, files: [] };
    }
    if (rel && (hasForbiddenPathSegment(relative(realRoot, realTarget)) || (await this.isInsideProtectedDataDirAsync(realTarget)))) {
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
        const dirents = await readdir(curr.dir, { withFileTypes: true });
        const candidates: Array<{ name: string; isDir: boolean; isSymlink: boolean }> = [];
        for (let i = 0; i < dirents.length; i += 1) {
          const ent = dirents[i]!;
          const canonName = canonicalizeSegment(ent.name);
          if (IGNORED_TREE_DIRS.has(ent.name) || IGNORED_TREE_DIRS.has(canonName) || FORBIDDEN_PATH_SEGMENTS.has(canonName)) continue;
          candidates.push({ name: ent.name, isDir: ent.isDirectory(), isSymlink: ent.isSymbolicLink() });
        }
        candidates.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

        let cursor = 0;
        while (cursor < candidates.length && items.length < maxItems) {
          const remaining = maxItems - items.length;
          const slice = candidates.slice(cursor, cursor + remaining);
          cursor += slice.length;
          const probed = new Array<{ item: WorkspaceTreeFileItem; childRealDir: string } | null>(slice.length).fill(null);
          await mapWithConcurrency(slice, TREE_STAT_CONCURRENCY, async (cand, idx) => {
            const full = join(curr.dir, cand.name);
            if (await this.isInsideProtectedDataDirAsync(full)) return;
            const st = await stat(full).catch(() => null);
            if (!st) return;
            let itemRel: string;
            let childRealDir = full;
            if (cand.isSymlink) {
              const entReal = await safeRealpathAsync(full);
              if (!entReal || !isPathInsideRoot(realRoot, entReal) || (await this.isInsideProtectedDataDirAsync(entReal))) return;
              itemRel = relative(realRoot, entReal).replace(/\\/g, '/');
              if (hasForbiddenPathSegment(itemRel)) return;
              childRealDir = entReal;
            } else {
              itemRel = curr.prefix + cand.name;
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
            if (!entry || items.length >= maxItems) continue;
            items.push(entry.item);
            if (recursive && entry.item.isDir && curr.depth < maxDepth && !visitedDirs.has(entry.childRealDir)) {
              visitedDirs.add(entry.childRealDir);
              queue.push({ dir: entry.childRealDir, prefix: `${entry.item.path}/`, depth: curr.depth + 1 });
            }
          }
        }
      } catch { /* ignore */ }
    }
    return { ok: true, workspacePath: root, files: items };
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
    if (await this.isInsideProtectedDataDirAsync(target)) {
      return { ok: false, status: 403, error: 'forbidden_path', path: clean, content: '敏感数据目录已拦截读取', truncated: false };
    }
    const realTarget = await safeRealpathAsync(target);
    if (!realTarget || !isPathInsideRoot(realRoot, realTarget)) {
      return { ok: false, status: 403, error: 'forbidden_path', path: clean, content: '越界路径已拦截', truncated: false };
    }
    if (
      hasForbiddenPathSegment(relative(realRoot, realTarget)) ||
      isSensitivePreviewFile(realTarget) ||
      (await this.isInsideProtectedDataDirAsync(realTarget))
    ) {
      return { ok: false, status: 403, error: 'forbidden_path', path: clean, content: '敏感文件或目录已拦截读取', truncated: false };
    }
    let st;
    try {
      st = await stat(realTarget);
    } catch {
      return { ok: false, status: 404, error: 'not_found', path: clean, content: '文件不存在', truncated: false };
    }
    if (!st.isFile()) {
      return { ok: false, status: 404, error: 'not_found', path: clean, content: '文件不存在', truncated: false };
    }

    const bytesToRead = Math.min(st.size, MAX_PREVIEW_BYTES);
    const buf = Buffer.alloc(bytesToRead);
    let bytesRead = 0;
    const fh = await open(realTarget, 'r');
    try {
      if (bytesToRead > 0) {
        const res = await fh.read(buf, 0, bytesToRead, 0);
        bytesRead = res.bytesRead;
      }
    } finally {
      await fh.close();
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
