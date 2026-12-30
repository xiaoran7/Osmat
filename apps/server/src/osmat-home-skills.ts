/**
 * Osmat disk skill parsing, enumeration, confinement, and sync helpers (`osmat-home-skills.ts`).
 * Re-exported from `osmat-home.ts` to keep each module focused and well within the 800-line ceiling.
 * Author: Tanner
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { SkillCategory, SkillDocument } from '@osmat/protocol';
import { scanSkillContent } from '@osmat/harness';
import { writeAtomicUtf8Sync } from './product-store-io.js';
import { isPathInsideRoot } from './workspace-path-guard.js';

/** Written into the folder of a skill installed from a Git repository. */
export const SKILL_ORIGIN_FILE = '.osmat-origin.json';

const VALID_SKILL_CATS = new Set<SkillCategory>(['mobile', 'code', 'desktop', 'devops', 'custom']);
const FRONTMATTER_DELIMITER_RE = /^---[ \t]*$/;
const YAML_BLOCK_SCALAR_RE = /^[>|][-+]?$/;

function formatFrontmatterScalar(raw: string): string {
  const clean = raw.replace(/[\r\n]+/g, ' ').trim();
  if (!clean) return '';
  if (YAML_BLOCK_SCALAR_RE.test(clean) || /^["']|["']$/.test(clean)) {
    return `"${clean}"`;
  }
  return clean;
}

export function sanitizeSkillSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'custom-skill';
}

/** Lines with the indentation of the first one removed; what is still indented belongs to the key above it. */
function frontmatterLines(lines: string[]): string[] {
  const indent = /^[ \t]*/.exec(lines[0] ?? '')![0];
  return lines.map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line));
}

function parseSkillFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const lf = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const meta: Record<string, string> = Object.create(null);
  const allLines = lf.split('\n');
  if (allLines.length >= 2 && FRONTMATTER_DELIMITER_RE.test(allLines[0]!)) {
    const closeIdx = allLines.findIndex((line, i) => i > 0 && FRONTMATTER_DELIMITER_RE.test(line));
    if (closeIdx !== -1) {
      const fmLines = allLines.slice(1, closeIdx);
      const body = allLines.slice(closeIdx + 1).join('\n').trim();
      const lines = fmLines.length > 0 ? frontmatterLines(fmLines) : [];
      for (const [index, line] of lines.entries()) {
        if (/^\s/.test(line)) continue;
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const k = line.slice(0, colon).trim().toLowerCase();
        const rawVal = line.slice(colon + 1).trim();
        let v: string;
        if (YAML_BLOCK_SCALAR_RE.test(rawVal)) {
          const rest = lines.slice(index + 1);
          const end = rest.findIndex((next) => /^\S/.test(next));
          v = rest.slice(0, end === -1 ? undefined : end).map((next) => next.trim()).filter(Boolean).join(' ');
        } else {
          v = rawVal.replace(/^["']|["']$/g, '');
        }
        if (k && v && !(k in meta)) meta[k] = v;
      }
      return { meta, body };
    }
  }
  return { meta, body: lf.trim() };
}

export function extractFrontmatterSkillId(raw: string, fallbackId: string): string {
  const { meta } = parseSkillFrontmatter(raw);
  return sanitizeSkillSlug(meta.id || fallbackId);
}

export function parseSkillMarkdownFile(
  raw: string,
  fallbackId: string,
  updatedAt: string,
  source: 'global' | 'project' = 'global',
): SkillDocument | null {
  const { meta, body } = parseSkillFrontmatter(raw);
  if (!body) return null;
  const headingMatch = /^#\s+(.+)$/m.exec(body);
  const id = sanitizeSkillSlug(meta.id || fallbackId);
  const name = meta.name || headingMatch?.[1]?.trim() || id;
  const summary = meta.summary || meta.description || body.replace(/^#.*$/gm, '').replace(/\s+/g, ' ').trim().slice(0, 140) || name;
  const catRaw = (meta.category || 'custom').toLowerCase() as SkillCategory;
  const category: SkillCategory = VALID_SKILL_CATS.has(catRaw) ? catRaw : 'custom';
  const autoLoad = meta.autoload === 'true' || meta.autoload === '1';
  const enabled = meta.enabled !== 'false' && meta.enabled !== '0';
  const requiresTools = meta.requirestools ? meta.requirestools.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const scan = scanSkillContent(`${name}\n${summary}\n${body}`);
  return {
    id, name, category, summary, enabled: scan.status === 'blocked' ? false : enabled,
    autoLoad, builtin: false, source, requiresTools, content: body,
    scanStatus: scan.status, scanFindings: scan.findings, updatedAt,
  };
}

function resolveWithinSkillsRoot(skillsRootReal: string, targetPath: string, rejectSymlink = false): string | null {
  try {
    if (rejectSymlink) {
      const st = lstatSync(targetPath, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile()) return null;
    }
    const targetReal = realpathSync.native(targetPath);
    return isPathInsideRoot(skillsRootReal, targetReal) ? targetReal : null;
  } catch {
    return null;
  }
}

interface DiskSkillCandidate {
  filePath: string;
  fallbackId: string;
  isNested: boolean;
}

function collectDiskSkillCandidates(skillsDir: string, source: 'global' | 'project' = 'global'): { rootReal: string; candidates: DiskSkillCandidate[] } | null {
  if (!skillsDir || !existsSync(skillsDir)) return null;
  let rootReal: string;
  try {
    rootReal = realpathSync.native(skillsDir);
  } catch {
    return null;
  }
  const strictProject = source === 'project';
  const candidates: DiskSkillCandidate[] = [];
  try {
    const entries = readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.md') && ent.name.toLowerCase() !== 'readme.md') {
        const filePath = join(skillsDir, ent.name);
        if (resolveWithinSkillsRoot(rootReal, filePath, strictProject)) {
          candidates.push({ filePath, fallbackId: ent.name.replace(/\.md$/i, ''), isNested: false });
        }
      } else if (ent.isDirectory()) {
        const nested = join(skillsDir, ent.name, 'SKILL.md');
        if (existsSync(nested) && resolveWithinSkillsRoot(rootReal, nested, strictProject)) {
          candidates.push({ filePath: nested, fallbackId: ent.name, isNested: true });
        }
      }
    }
  } catch { /* ignore */ }
  return { rootReal, candidates };
}

/** Fast stat-only signature for detecting disk skill additions, edits, and deletions without reading file bodies. */
export function computeDiskSkillsSignature(skillsDir: string, source: 'global' | 'project' = 'global'): string {
  const collected = collectDiskSkillCandidates(skillsDir, source);
  if (!collected || collected.candidates.length === 0) return 'empty';
  const strictProject = source === 'project';
  const parts: string[] = [];
  for (const cand of collected.candidates) {
    try {
      const safePath = resolveWithinSkillsRoot(collected.rootReal, cand.filePath, strictProject);
      if (!safePath) continue;
      const st = statSync(safePath);
      if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
      parts.push(`${cand.filePath}|${st.size}|${st.mtimeMs}`);
    } catch { /* ignore */ }
  }
  return parts.length > 0 ? parts.join('\n') : 'empty';
}

export {
  computeDiskSkillsSignatureAsync,
  loadDiskSkillsFromOsmatHomeAsync,
  type ComputeDiskSkillsSignatureOptions,
  type DiskSkillScanEntry,
  type DiskSkillScanSnapshot,
  type LoadDiskSkillsAsyncOptions,
} from './osmat-home-skills-async.js';

function matchesSkillFileId(filePath: string, fallbackId: string, slug: string): boolean {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > 256 * 1024) return false;
    const { meta, body } = parseSkillFrontmatter(readFileSync(filePath, 'utf8'));
    return Boolean(body) && sanitizeSkillSlug(meta.id || fallbackId) === slug;
  } catch {
    return false;
  }
}

function allocateSkillFilePath(skillsDir: string, slug: string): string {
  const directFlat = join(skillsDir, `${slug}.md`);
  if (!existsSync(directFlat)) return directFlat;
  for (let i = 2; i < 10_000; i += 1) {
    const candidate = join(skillsDir, `${slug}-${i}.md`);
    if (!existsSync(candidate)) return candidate;
  }
  return join(skillsDir, `${slug}-${Date.now()}.md`);
}

function resolveExistingSkillFilePath(skillsDir: string, skillId: string): string | null {
  const collected = collectDiskSkillCandidates(skillsDir);
  if (!collected) return null;
  const slug = sanitizeSkillSlug(skillId);
  for (const cand of collected.candidates) {
    const safePath = resolveWithinSkillsRoot(collected.rootReal, cand.filePath);
    if (safePath && matchesSkillFileId(safePath, cand.fallbackId, slug)) return safePath;
  }
  return null;
}

/** Loads custom Markdown playbooks from `<skillsDir>/<name>.md` (excluding README.md) and `<skillsDir>/<name>/SKILL.md`. */
export function loadDiskSkillsFromOsmatHome(
  skillsDir: string,
  source: 'global' | 'project' = 'global',
): SkillDocument[] {
  const collected = collectDiskSkillCandidates(skillsDir, source);
  if (!collected) return [];
  const strictProject = source === 'project';
  const out: SkillDocument[] = [];
  const seen = new Set<string>();
  for (const cand of collected.candidates) {
    try {
      const safePath = resolveWithinSkillsRoot(collected.rootReal, cand.filePath, strictProject);
      if (!safePath) continue;
      const st = statSync(safePath);
      if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
      const parsed = parseSkillMarkdownFile(readFileSync(safePath, 'utf8'), cand.fallbackId, st.mtime.toISOString(), source);
      if (parsed && !seen.has(parsed.id)) {
        seen.add(parsed.id);
        out.push(cand.isNested ? { ...parsed, directory: resolve(dirname(safePath)) } : parsed);
      }
    } catch { /* ignore unreadable skill file */ }
  }
  return out;
}

export function formatSkillMarkdown(skill: SkillDocument): string {
  const slug = sanitizeSkillSlug(skill.id);
  const categoryRaw = skill.category.replace(/[\r\n]+/g, ' ').trim().toLowerCase() as SkillCategory;
  const category: SkillCategory = VALID_SKILL_CATS.has(categoryRaw) ? categoryRaw : 'custom';
  const requiresTools = skill.requiresTools
    .map((tool) => tool.replace(/[\r\n]+/g, ' ').replace(/,/g, '').trim())
    .filter(Boolean);
  return [
    '---',
    `id: ${slug}`,
    `name: ${formatFrontmatterScalar(skill.name)}`,
    `category: ${category}`,
    `summary: ${formatFrontmatterScalar(skill.summary)}`,
    `autoLoad: ${skill.autoLoad ? 'true' : 'false'}`,
    `enabled: ${skill.enabled ? 'true' : 'false'}`,
    ...(requiresTools.length > 0 ? [`requiresTools: ${formatFrontmatterScalar(requiresTools.join(','))}`] : []),
    '---',
    '',
    skill.content.replace(/\r\n/g, '\n').trimEnd(),
    '',
  ].join('\n');
}

export function writeCustomSkillToOsmatHome(skillsDir: string, skill: SkillDocument): void {
  if (!skillsDir || skill.builtin || skill.source === 'project') return;
  try {
    mkdirSync(skillsDir, { recursive: true });
    const slug = sanitizeSkillSlug(skill.id);
    const existingTarget = resolveExistingSkillFilePath(skillsDir, skill.id);
    writeAtomicUtf8Sync(existingTarget ?? allocateSkillFilePath(skillsDir, slug), formatSkillMarkdown(skill), false);
  } catch { /* non-fatal disk mirror */ }
}

export function removeCustomSkillFromOsmatHome(skillsDir: string, skillId: string): void {
  const collected = collectDiskSkillCandidates(skillsDir);
  if (!collected) return;
  const slug = sanitizeSkillSlug(skillId);
  for (const cand of collected.candidates) {
    if (!matchesSkillFileId(cand.filePath, cand.fallbackId, slug)) continue;
    if (cand.isNested) {
      const parentDir = dirname(cand.filePath);
      const safeParent = resolveWithinSkillsRoot(collected.rootReal, parentDir);
      if (
        safeParent &&
        safeParent !== collected.rootReal &&
        existsSync(join(safeParent, SKILL_ORIGIN_FILE)) &&
        resolveWithinSkillsRoot(collected.rootReal, cand.filePath)
      ) {
        try {
          rmSync(safeParent, { recursive: true, force: true });
          continue;
        } catch { /* non-fatal; fall through to remove SKILL.md */ }
      }
    }
    try {
      rmSync(cand.filePath, { force: true });
    } catch { /* isolate per-entry delete failure */ }
    if (cand.isNested) {
      const parentDir = dirname(cand.filePath);
      try {
        if (readdirSync(parentDir).length === 0) {
          rmSync(parentDir, { recursive: true, force: true });
        }
      } catch { /* keep non-empty user folder */ }
    }
  }
}

export function syncCustomSkillsWithOsmatHome(skillsDir: string, skills: readonly SkillDocument[]): void {
  if (!skillsDir) return;
  const customSkills = skills.filter((s) => !s.builtin && s.source !== 'project');
  const keepIds = new Set(customSkills.map((s) => sanitizeSkillSlug(s.id)));
  for (const skill of customSkills) {
    writeCustomSkillToOsmatHome(skillsDir, skill);
  }
  for (const onDisk of loadDiskSkillsFromOsmatHome(skillsDir)) {
    if (!keepIds.has(sanitizeSkillSlug(onDisk.id))) {
      removeCustomSkillFromOsmatHome(skillsDir, onDisk.id);
    }
  }
}
