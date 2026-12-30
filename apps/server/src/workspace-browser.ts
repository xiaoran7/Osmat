/**
 * Osmat v2.4.0 — Registered Multi-Workspace Browser & Safe File Preview (`workspace-browser.ts`).
 * - Strictly confines `/v1/workspaces/files` reads to explicitly registered workspaces (blocks arbitrary host reads)
 * - Enforces `realpath` containment (blocks symlink escape) and bounded chunk reads (blocks large-file OOM)
 * Author: Tanner
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, relative, resolve } from 'node:path';
import type {
  WorkspaceBrowseEntry,
  WorkspaceBrowseResult,
  WorkspaceDirectoryEntry,
  WorkspaceTreeFileItem,
} from '@osmat/protocol';
import { decodeUtf8Prefix, isDirectoryAsync, mapWithConcurrency, pathExists, readFilePrefix, safeRealpath, safeRealpathAsync } from './workspace-fs-helpers.js';
import { readWorkspaceGitMetadata, type WorkspaceGitMeta } from './workspace-git-meta.js';
import {
  canonicalizeSegment, expandHomeDir, FORBIDDEN_PATH_SEGMENTS, hasForbiddenPathSegment, hasInvalidPathChars,
  IGNORED_TREE_DIRS, isAbsoluteWorkspacePath, isPathInsideRoot, isProtectedSystemPath, isSensitivePreviewFile, makeWorkspaceId,
} from './workspace-path-guard.js';

const MAX_PREVIEW_BYTES = 64 * 1024;
const MAX_PREVIEW_CHARS = 24_000;

export type RegisteredWorkspaceResolution =
  | { status: 'ok'; path: string }
  | { status: 'missing'; path: string }
  | { status: 'unregistered' };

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
        applyGitMeta(ws, await readWorkspaceGitMetadata(ws.path, forceRefresh, (p) => this.isProtectedPath(p)));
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
    applyGitMeta(entry, await readWorkspaceGitMetadata(resolved, forceRefresh, (p) => this.isProtectedPath(p)));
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
    applyGitMeta(entry, await readWorkspaceGitMetadata(abs, true, (p) => this.isProtectedPath(p)));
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

  public async resolveRegisteredWorkspaceStatusAsync(pathOrId?: string): Promise<RegisteredWorkspaceResolution> {
    const clean = pathOrId?.trim() || this.defaultWorkspaceRoot;
    const byId = this.workspaces.get(clean) ?? this.scopedWorkspaces.get(clean);
    const abs = byId?.path ?? resolve(clean);
    const lookupId = makeWorkspaceId(abs);
    const direct = byId ?? this.workspaces.get(lookupId) ?? this.scopedWorkspaces.get(lookupId);
    if (direct && relative(direct.path, abs) === '') {
      return (await pathExists(direct.path))
        ? { status: 'ok', path: direct.path }
        : { status: 'missing', path: direct.path };
    }
    const real = await safeRealpathAsync(abs);
    if (!real) return { status: 'unregistered' };
    for (const pool of [this.workspaces.values(), this.scopedWorkspaces.values()]) {
      for (const ws of pool) {
        const registered = await safeRealpathAsync(ws.path);
        if (registered && relative(registered, real) === '') return { status: 'ok', path: ws.path };
      }
    }
    return { status: 'unregistered' };
  }

  public async resolveRegisteredWorkspacePathAsync(pathOrId?: string): Promise<string | null> {
    const resolved = await this.resolveRegisteredWorkspaceStatusAsync(pathOrId);
    return resolved.status === 'ok' ? resolved.path : null;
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
    const resolved = await this.resolveRegisteredWorkspaceStatusAsync(workspacePath);
    if (resolved.status === 'unregistered') {
      return { ok: false, error: 'workspace_not_registered', files: [] };
    }
    if (resolved.status === 'missing') {
      return { ok: false, error: 'workspace_missing', workspacePath: resolved.path, files: [] };
    }
    const root = resolved.path;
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
    const resolved = await this.resolveRegisteredWorkspaceStatusAsync(workspacePath);
    const clean = relFile.replace(/^[/\\]+/, '');
    if (resolved.status === 'unregistered') {
      return { ok: false, status: 403, error: 'workspace_not_registered', path: clean, content: '未注册的工作区目录，已拦截读取', truncated: false };
    }
    if (resolved.status === 'missing') {
      return { ok: false, status: 404, error: 'workspace_missing', path: clean, content: '工作区目录不存在', truncated: false };
    }
    const root = resolved.path;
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
