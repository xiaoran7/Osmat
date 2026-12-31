/**
 * Installs skills from Git repositories into `<skillsDir>/<id>/` (`skill-installer.ts`).
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { scanSkillContent } from '@osmat/harness';
import type { SkillDocument, SkillGitOrigin, SkillInstallCandidate, SkillInstallPreview } from '@osmat/protocol';
import { extractFrontmatterSkillId, formatSkillMarkdown, parseSkillMarkdownFile, sanitizeSkillSlug, SKILL_ORIGIN_FILE } from './osmat-home.js';
import { type DnsLookupAllFn, validateSafePublicUrl, verifyResolvedDnsIsPublic } from './ssrf-fetch.js';
import { execGit } from './worktree-git-helpers.js';

const CLONE_TIMEOUT_MS = 90_000;
const MAX_SEARCH_DEPTH = 5;
const MAX_CANDIDATES = 200;
const MAX_FILES = 300;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_SKILL_MD_BYTES = 256 * 1024;
const INSPECT_CONCURRENCY = 6;

export class SkillInstallError extends Error {}

export interface SkillInstallHost {
  getSkill(id: string): SkillDocument | undefined;
  /** Reloads the skills folder after its files changed. */
  reload(): Promise<unknown>;
}

type StoredOrigin = SkillGitOrigin & { digest: string };

/** Accepts `owner/repo` for GitHub, or an https address without credentials. */
export function normalizeSkillRepo(input: unknown): string {
  const text = typeof input === 'string' ? input.trim() : '';
  if (/^[\w.-]+\/[\w.-]+$/.test(text)) return `https://github.com/${text.replace(/\.git$/, '')}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new SkillInstallError('请填写 GitHub 的 "作者/仓库"，或完整的 https 仓库地址。');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new SkillInstallError('仓库地址须以 https:// 开头，且不能带账号、密码或参数。');
  }
  if (!validateSafePublicUrl(url.href).ok) {
    throw new SkillInstallError('仓库地址必须是公开可访问的 https 地址，不能指向本机或内网。');
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/, '');
  if (path.split('/').length < 3 || (url.hostname === 'github.com' && path.split('/').length !== 3)) {
    throw new SkillInstallError('请填写仓库首页的地址，不要带分支或文件夹。');
  }
  return `https://${url.host}${path}`;
}

/** On Unix a backslash is an ordinary character of a file name and must stay one. */
function slashPath(from: string, to: string): string {
  return relative(from, to).split(sep).join('/');
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await worker(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  return results;
}

/** Relative paths of the regular files under `dir`; links are left out so nothing outside it is ever copied. */
async function listFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (current: string): Promise<void> => {
    const entries = (await readdir(current, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (files.length > MAX_FILES || entry.name === '.git' || entry.name === 'node_modules' || entry.name === SKILL_ORIGIN_FILE) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files.push(slashPath(dir, full));
    }
  };
  await walk(dir);
  return files;
}

/** Windows may still hold a file for a moment; what was done before must not be reported as failed because of that. */
async function removeTemp(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (err) {
    console.warn(`[osmat-hub] could not remove ${dir}`, err);
  }
}

async function findSkillDirs(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (found.length >= MAX_CANDIDATES) return;
    const entries = await readdir(dir, { withFileTypes: true });
    if (entries.some((entry) => entry.isFile() && entry.name === 'SKILL.md')) {
      found.push(dir);
      return;
    }
    if (depth >= MAX_SEARCH_DEPTH) return;
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules') await walk(join(dir, entry.name), depth + 1);
    }
  };
  await walk(root, 0);
  return found;
}

/** Switching a skill on or off rewrites its frontmatter, so only what the user would call its content counts. */
async function digestOf(dir: string): Promise<string> {
  const hash = createHash('sha256');
  for (const file of await listFiles(dir)) {
    const raw = await readFile(join(dir, file));
    const parsed = file === 'SKILL.md' ? parseSkillMarkdownFile(raw.toString('utf8'), 'skill', '') : null;
    hash.update(`${file}\0`).update(parsed ? JSON.stringify([parsed.name, parsed.summary, parsed.content, parsed.category, parsed.requiresTools]) : raw).update('\0');
  }
  return hash.digest('hex');
}

/** One download at a time for the whole process. */
let busy = false;

export class SkillInstaller {
  constructor(
    private readonly host: SkillInstallHost,
    private readonly skillsDir: string | null,
    private readonly cloneUrl: (repo: string) => string = (repo) => repo,
    private readonly dnsLookup?: DnsLookupAllFn,
  ) {}

  /** Installed skills with where they came from. */
  async origins(): Promise<Array<SkillGitOrigin & { id: string }>> {
    if (!this.skillsDir) return [];
    let entries;
    try {
      entries = await readdir(this.skillsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const dirs = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'));
    const results = await mapWithConcurrency(dirs, INSPECT_CONCURRENCY, async (entry) => {
      const origin = await this.originOf(entry.name);
      return origin ? { id: entry.name, repo: origin.repo, path: origin.path, commit: origin.commit, installedAt: origin.installedAt } : null;
    });
    return results.filter((item): item is SkillGitOrigin & { id: string } => item !== null);
  }

  /** The newest commit of each repository in use, or an error for one that cannot be reached. */
  async latestCommits(): Promise<Record<string, { commit?: string; error?: string }>> {
    const repos = [...new Set((await this.origins()).map((origin) => origin.repo))];
    return Object.fromEntries(await Promise.all(repos.map(async (repo) => {
      try {
        normalizeSkillRepo(repo);
        const targetUrl = this.cloneUrl(repo);
        await this.assertSafeRemoteUrl(targetUrl);
        const res = await this.git(tmpdir(), targetUrl, ['ls-remote', '--', targetUrl, 'HEAD'], 20_000);
        const commit = /^([0-9a-f]{40,64})\s/.exec(res.stdout)?.[1];
        return [repo, res.ok && commit ? { commit } : { error: '无法读取仓库。' }] as const;
      } catch {
        return [repo, { error: '无法读取仓库。' }] as const;
      }
    })));
  }

  async preview(input: unknown): Promise<SkillInstallPreview> {
    const repo = normalizeSkillRepo(input);
    return this.withClone(repo, async (root, commit) => ({ repo, commit, skills: (await this.inspect(repo, root)).map(({ candidate }) => candidate) }));
  }

  /** `commit` and `localDigests` (by path) are what the user looked at; anything that changed since has to be looked at again. */
  async install(input: unknown, commit: unknown, paths: unknown, localDigests: unknown = {}): Promise<string[]> {
    const repo = normalizeSkillRepo(input);
    const skillsDir = this.skillsDir;
    if (!skillsDir) throw new SkillInstallError('当前服务没有数据目录，不能安装技能。');
    if (!Array.isArray(paths) || paths.length === 0) throw new SkillInstallError('请至少选择一个技能。');
    return this.withClone(repo, async (root, head) => {
      if (head !== commit) throw new SkillInstallError('仓库在你查看之后有更新，请重新查看再安装。');
      const found = await this.inspect(repo, root);
      const chosen = [...new Set(paths)].map((path) => {
        const match = found.find(({ candidate }) => candidate.path === path);
        if (!match) throw new SkillInstallError(`仓库里没有 "${String(path)}"。`);
        if (match.candidate.problem) throw new SkillInstallError(`"${match.candidate.name}" 不能安装：${match.candidate.problem}`);
        const seen = Object.entries(localDigests ?? {}).find(([path]) => path === match.candidate.path)?.[1];
        if (match.candidate.localDigest !== seen) throw new SkillInstallError(`"${match.candidate.name}" 在你查看之后有改动，请重新查看再安装。`);
        return match;
      });
      // Nothing else runs between the check above and the last replacement.
      for (const { dir, candidate } of chosen) {
        await this.place(skillsDir, dir, candidate, { repo, path: candidate.path, commit: head, installedAt: new Date().toISOString() });
      }
      await this.host.reload();
      return chosen.map(({ candidate }) => candidate.id);
    });
  }

  private async inspect(repo: string, root: string): Promise<Array<{ dir: string; candidate: SkillInstallCandidate }>> {
    const dirs = await findSkillDirs(root);
    const inspected = await mapWithConcurrency(dirs, INSPECT_CONCURRENCY, async (dir) => {
      const path = slashPath(root, dir);
      if ((await stat(join(dir, 'SKILL.md'))).size > MAX_SKILL_MD_BYTES) {
        const name = path ? basename(path) : basename(repo);
        return {
          oversized: true as const,
          dir,
          candidate: { id: sanitizeSkillSlug(name), name, summary: '', path, fileCount: 0, scanStatus: 'clean' as const, scanFindings: [], problem: 'SKILL.md 超过 256 KB。', installed: false, modified: false },
        };
      }
      const [files, raw] = await Promise.all([listFiles(dir), readFile(join(dir, 'SKILL.md'), 'utf8')]);
      // An id cut at a dash changes when it is normalized again, and the folder must keep matching it.
      const id = sanitizeSkillSlug(extractFrontmatterSkillId(raw, path ? basename(path) : basename(repo)));
      const parsed = parseSkillMarkdownFile(raw, id, '');
      const findings: string[] = [];
      let totalBytes = 0;
      let lfs = false;
      if (files.length <= MAX_FILES) {
        for (const file of files) {
          const { size } = await stat(join(dir, file));
          totalBytes += size;
          if (totalBytes > MAX_TOTAL_BYTES) break;
          // UTF-16 scripts and padded ones carry NUL bytes and still run; without them their commands are readable here.
          const content = (await readFile(join(dir, file), 'utf8')).replaceAll('\0', '');
          lfs ||= content.startsWith('version https://git-lfs.github.com/spec/');
          findings.push(...scanSkillContent(content).findings.map((finding) => `${file}: ${finding}`));
        }
      }
      const blocked = findings.some((finding) => finding.includes('[BLOCKED]'));
      const origin = await this.originOf(id);
      const installed = origin?.repo === repo && origin.path === path;
      const localDigest = installed ? await digestOf(join(this.skillsDir!, id)) : undefined;
      const modified = installed && localDigest !== origin.digest;
      const existing = this.host.getSkill(id);
      const hasExistingDir = !installed && !existing && Boolean(this.skillsDir)
        ? await stat(join(this.skillsDir!, id)).then(() => true, () => false)
        : false;
      return {
        oversized: false as const,
        dir, path, id, parsed, fileCount: files.length, totalBytes, lfs, blocked, findings, installed, modified, localDigest, existing, hasExistingDir,
      };
    });

    const seen = new Set<string>();
    return inspected.map((item) => {
      if (item.oversized) return { dir: item.dir, candidate: item.candidate };
      const { dir, path, id, parsed, fileCount, totalBytes, lfs, blocked, findings, installed, modified, localDigest, existing, hasExistingDir } = item;
      const problem = !parsed ? 'SKILL.md 是空的。'
        : fileCount > MAX_FILES || totalBytes > MAX_TOTAL_BYTES ? `文件超过 ${MAX_FILES} 个或 ${MAX_TOTAL_BYTES / 1024 / 1024} MB。`
          : lfs ? '包含 Git LFS 文件，暂不支持。'
          : blocked ? '安全扫描发现危险内容。'
            : seen.has(id) ? '仓库里有同名技能。'
              : existing?.builtin ? '与内置技能同名。'
                : !installed && (existing || hasExistingDir) ? '已有同名技能，请先删除它。'
                  : undefined;
      seen.add(id);
      return {
        dir,
        candidate: {
          id, name: parsed?.name ?? id, summary: parsed?.summary ?? '', path, fileCount,
          scanStatus: blocked ? 'blocked' : findings.length > 0 ? 'warn' : 'clean', scanFindings: findings, problem, installed,
          modified, localDigest,
        },
      };
    });
  }

  private async place(skillsDir: string, from: string, { id }: SkillInstallCandidate, origin: Omit<StoredOrigin, 'digest'>): Promise<void> {
    await mkdir(skillsDir, { recursive: true });
    // Dot folders are ignored by the skill loader, so a half-copied skill is never picked up.
    const staging = await mkdtemp(join(skillsDir, '.installing-'));
    const target = join(skillsDir, id);
    try {
      const next = join(staging, id);
      const files = await listFiles(from);
      await mapWithConcurrency(files, INSPECT_CONCURRENCY, async (file) => {
        const dest = join(next, file);
        await mkdir(dirname(dest), { recursive: true });
        await cp(join(from, file), dest);
      });
      const before = this.host.getSkill(id);
      const skill = parseSkillMarkdownFile(await readFile(join(from, 'SKILL.md'), 'utf8'), id, '')!;
      // A repository must not be able to put its skill into every conversation by itself.
      await writeFile(join(next, 'SKILL.md'), formatSkillMarkdown({ ...skill, id, enabled: before?.enabled ?? true, autoLoad: before?.autoLoad ?? false }), 'utf8');
      const digest = await digestOf(next);
      await writeFile(join(next, SKILL_ORIGIN_FILE), `${JSON.stringify({ ...origin, digest }, null, 2)}\n`);
      const previous = join(staging, '.previous');
      let movedPrevious = false;
      try {
        await rename(target, previous);
        movedPrevious = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      try {
        await rename(next, target);
      } catch (err) {
        if (movedPrevious) await rename(previous, target);
        throw err;
      }
    } finally {
      await removeTemp(staging);
    }
  }

  private async originOf(id: string): Promise<StoredOrigin | null> {
    const file = this.skillsDir ? join(this.skillsDir, id, SKILL_ORIGIN_FILE) : '';
    if (!file) return null;
    try {
      const [raw] = await Promise.all([readFile(file, 'utf8'), stat(join(dirname(file), 'SKILL.md'))]);
      const origin = JSON.parse(raw) as StoredOrigin;
      return typeof origin.repo === 'string' && typeof origin.path === 'string' && typeof origin.commit === 'string' ? origin : null;
    } catch {
      return null;
    }
  }

  private async assertSafeRemoteUrl(targetUrl: string): Promise<void> {
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== 'https:') return;
    const urlCheck = validateSafePublicUrl(targetUrl);
    if (!urlCheck.ok) {
      throw new SkillInstallError('仓库地址必须是公开可访问的 https 地址，不能指向本机或内网。');
    }
    // Pre-flight DNS validation plus http.followRedirects=false mitigates direct and redirect SSRF;
    // full DNS-rebinding immunity would require curl --resolve pinning, which git does not expose directly.
    const dnsCheck = await verifyResolvedDnsIsPublic(urlCheck.parsed, this.dnsLookup);
    if (!dnsCheck.ok) {
      throw new SkillInstallError(
        dnsCheck.error.startsWith('SSRF protection')
          ? '仓库地址解析到了本机或内网地址，已拒绝访问。'
          : '无法解析仓库域名，请检查网络或仓库地址。',
      );
    }
  }

  private async withClone<T>(repo: string, use: (root: string, commit: string) => Promise<T>): Promise<T> {
    const targetUrl = this.cloneUrl(repo);
    await this.assertSafeRemoteUrl(targetUrl);
    if (busy) throw new SkillInstallError('正在处理另一个仓库，请稍后再试。');
    busy = true;
    let dir: string | null = null;
    try {
      dir = await mkdtemp(join(tmpdir(), 'osmat-skill-'));
      const root = join(dir, 'repo');
      const cloned = await this.git(dir, targetUrl, ['clone', '--quiet', '--no-checkout', '--template=', '--depth', '1', '--no-tags', '--no-recurse-submodules', '--', targetUrl, root], CLONE_TIMEOUT_MS);
      if (/ENOENT/.test(cloned.stderr)) throw new SkillInstallError('这台机器没有安装 Git，安装后才能从仓库安装技能。');
      if (!cloned.ok) {
        console.warn(`[osmat-hub] git clone failed for ${repo}: ${cloned.stderr.trim().split('\n').at(-1)?.slice(0, 300) || 'unknown error'}`);
        throw new SkillInstallError('无法下载仓库，请确认仓库地址可公开访问且网络连接正常。');
      }
      const head = await execGit(root, ['rev-parse', 'HEAD']);
      if (!head.ok) throw new SkillInstallError('仓库是空的。');
      // This file outranks the repository's own .gitattributes: files are written as stored, and no content filter set up on this machine runs on them.
      await mkdir(join(root, '.git/info'), { recursive: true });
      await writeFile(join(root, '.git/info/attributes'), '* -filter -text -eol -ident -working-tree-encoding\n');
      const checkedOut = await this.git(root, targetUrl, ['reset', '--hard', '--quiet'], CLONE_TIMEOUT_MS);
      if (!checkedOut.ok) throw new SkillInstallError('无法取出仓库里的文件。');
      // Links are checked out as small text files on every system; drop them so they are neither shown nor installed.
      const tracked = await execGit(root, ['ls-files', '-s', '-z']);
      if (!tracked.ok) throw new SkillInstallError('无法读取仓库的文件列表。');
      for (const line of tracked.stdout.split('\0')) if (line.startsWith('120000 ')) await rm(join(root, line.slice(line.indexOf('\t') + 1)), { force: true });
      return await use(root, head.stdout.trim());
    } finally {
      busy = false;
      if (dir) await removeTemp(dir);
    }
  }

  private git(cwd: string, targetUrl: string, args: string[], timeoutMs: number) {
    const scheme = new URL(targetUrl).protocol.slice(0, -1);
    const config = [
      'core.symlinks=false', 'core.autocrlf=false', 'core.fsmonitor=false', 'core.hooksPath=/dev/null', 'submodule.recurse=false',
      'http.followRedirects=false', 'protocol.allow=never', `protocol.${scheme}.allow=always`,
    ].flatMap((entry) => ['-c', entry]);
    return execGit(cwd, [...config, ...args], timeoutMs, { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });
  }
}
