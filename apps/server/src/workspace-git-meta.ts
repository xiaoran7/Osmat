/**
 * Workspace Git Metadata Discovery (`workspace-git-meta.ts`).
 * Walks bounded ancestor directories to discover `.git` directories or pointer files
 * for subdirectory and worktree workspaces, with scoped dirty counts.
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { hasForbiddenPathSegment, isProtectedSystemPath } from './workspace-path-guard.js';

const GIT_META_TTL_MS = 6_000;
const MAX_GIT_ANCESTOR_DEPTH = 64;

export interface WorkspaceGitMeta {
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

function parseOriginRepoName(cfgText: string | null): string | undefined {
  if (cfgText === null) return undefined;
  const remoteOriginBlock = /\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/.exec(cfgText);
  const urlMatch = remoteOriginBlock ? /^\s*url\s*=\s*(.+)$/m.exec(remoteOriginBlock[1]!) : null;
  return urlMatch?.[1] ? parseRepoNameFromRemote(urlMatch[1]) : undefined;
}

export async function readFastGitHeadAndOrigin(
  cwd: string,
  isProtectedPath?: (path: string) => boolean,
): Promise<{ isGitRepo: boolean; branch?: string; repoName?: string }> {
  let cursor = resolve(cwd);
  let gitOwnerDir: string | null = null;
  let dotGit: string | null = null;
  let st: Awaited<ReturnType<typeof stat>> | null = null;

  for (let depth = 0; depth < MAX_GIT_ANCESTOR_DEPTH; depth += 1) {
    if (isProtectedSystemPath(cursor) || hasForbiddenPathSegment(cursor) || isProtectedPath?.(cursor)) {
      break;
    }
    const candidate = join(cursor, '.git');
    try {
      const candidateStat = await stat(candidate);
      gitOwnerDir = cursor;
      dotGit = candidate;
      st = candidateStat;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return { isGitRepo: false };
      }
    }
    const parent = dirname(cursor);
    if (!parent || parent === cursor) break;
    cursor = parent;
  }

  if (!dotGit || !st || !gitOwnerDir) {
    return { isGitRepo: false };
  }

  try {
    let gitDir = dotGit;
    if (st.isFile()) {
      const ptr = (await readFile(dotGit, 'utf8')).trim();
      if (!ptr.startsWith('gitdir:')) return { isGitRepo: false };
      const target = ptr.slice(7).trim();
      if (!target) return { isGitRepo: false };
      gitDir = resolve(gitOwnerDir, target);
    } else if (!st.isDirectory()) {
      return { isGitRepo: false };
    }
    let branch: string | undefined;
    const headRaw = await readFile(join(gitDir, 'HEAD'), 'utf8').catch(() => null);
    if (headRaw !== null) {
      const head = headRaw.trim();
      if (head.startsWith('ref: refs/heads/')) branch = head.slice('ref: refs/heads/'.length).trim() || undefined;
      else if (head.length >= 7) branch = head.slice(0, 7);
    }
    let repoName = parseOriginRepoName(await readFile(join(gitDir, 'config'), 'utf8').catch(() => null));
    if (!repoName) {
      const commonRel = (await readFile(join(gitDir, 'commondir'), 'utf8').catch(() => '')).trim();
      if (commonRel) {
        repoName = parseOriginRepoName(await readFile(join(resolve(gitDir, commonRel), 'config'), 'utf8').catch(() => null));
      }
    }
    return { isGitRepo: true, branch, repoName };
  } catch {
    return { isGitRepo: true };
  }
}

export async function readWorkspaceGitMetadata(
  cwd: string,
  force = false,
  isProtectedPath?: (path: string) => boolean,
): Promise<WorkspaceGitMeta> {
  const absCwd = resolve(cwd);
  const cached = gitMetaCache.get(absCwd);
  if (!force && cached && Date.now() - cached.at < GIT_META_TTL_MS) return { ...cached.meta };

  const fast = await readFastGitHeadAndOrigin(absCwd, isProtectedPath);
  if (!fast.isGitRepo) {
    const nonGit: WorkspaceGitMeta = { isGitRepo: false };
    gitMetaCache.set(absCwd, { at: Date.now(), meta: nonGit });
    return nonGit;
  }

  const [statusRaw, logRaw] = await Promise.all([
    execGitBrief(absCwd, ['status', '--porcelain=v1', '-b', '--', '.']),
    execGitBrief(absCwd, ['log', '-1', '--format=%h\t%s']),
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
  gitMetaCache.set(absCwd, { at: Date.now(), meta });
  return { ...meta };
}
