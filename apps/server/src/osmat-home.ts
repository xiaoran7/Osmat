/**
 * Osmat Standard Agent Home Directory (`.Osmat/`) Layout & Config Sync (`osmat-home.ts`).
 * Mirrors standard local agent conventions (`~/.Osmat/config.json`, `memory/`, `skills/`):
 * - Keeps agent memory files (`memory/MEMORY.md`, `memory/USER.md`) strictly local for file-based inspection.
 * - Syncs non-secret configuration to `config.json` (never writes plaintext API keys, tokens, or cookies).
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { normalizeAutoApproveSettings, type AutoApproveSettings, type ExecutionPlane, type HarnessMode, type SkillCategory, type SkillDocument } from '@osmat/protocol';
import { scanSkillContent } from '@osmat/harness';
import {
  VALID_MODES,
  VALID_PLANES,
  type ProductSettings,
} from './product-store-helpers.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';

export interface OsmatConfigDiagnostic {
  code: string;
  field?: string;
  message: string;
}

export interface OsmatHomeLayout {
  rootDir: string;
  configFile: string;
  memoryDir: string;
  memoryFile: string;
  userMemoryFile: string;
  skillsDir: string;
  commandsDir: string;
  runnerDir: string;
  memoryPrivacy: 'file-only';
  initialized: boolean;
  configDiagnostics: OsmatConfigDiagnostic[];
}

export type { LegacyRunnerMigrationResult } from './osmat-runner-migration.js';
export {
  extractRunnerDeviceId,
  isFileStrictlyNewer,
  isLegacyRunnerFileCompatible,
  liveCodexEndpoint,
  migrateLegacyRunnerConfig,
  migrateLegacyRunnerConfigToDir,
  readRunnerGatewayHint,
  readRunnerGatewayHintFromDir,
  readValidRunnerJson,
  syncRunnerGatewayHint,
  syncRunnerGatewayHintToDir,
} from './osmat-runner-migration.js';

export interface OsmatConfigFileSchema {
  $schema: 'osmat.config.v1';
  version: string;
  defaultModelId: string;
  defaultHarnessMode: HarnessMode;
  defaultExecutionPlane: ExecutionPlane;
  upstreamBaseUrl: string;
  agentHubBaseUrl: string;
  smartPcActiveMute?: boolean;
  fcmEnabled?: boolean;
  notificationsEnabled?: boolean;
  autoApprove?: AutoApproveSettings;
  memoryPrivacy: 'file-only';
  paths: {
    memoryDir: string;
    skillsDir: string;
  };
  updatedAt: string;
}

const SKILLS_README_CONTENT = [
  '# Osmat Skills Directory (`.Osmat/skills/`)',
  '',
  'Place custom `SKILL.md` playbooks here or manage them inside Osmat Settings -> Skills & Tools.',
  'Memories live privately in `../memory/MEMORY.md` and `../memory/USER.md` for direct file inspection.',
  '',
].join('\n');

export function resolveDefaultOsmatHomeDir(): string {
  const envHome = process.env.OSMAT_HOME?.trim();
  if (envHome) return resolve(envHome);
  return join(homedir(), '.Osmat');
}

export function buildOsmatHomeLayout(rootDir: string): OsmatHomeLayout {
  const absRoot = resolve(rootDir);
  const memoryDir = join(absRoot, 'memory');
  const skillsDir = join(absRoot, 'skills');
  const commandsDir = join(absRoot, 'commands');
  const runnerDir = join(absRoot, 'runner');
  return {
    rootDir: absRoot,
    configFile: join(absRoot, 'config.json'),
    memoryDir,
    memoryFile: join(memoryDir, 'MEMORY.md'),
    userMemoryFile: join(memoryDir, 'USER.md'),
    skillsDir,
    commandsDir,
    runnerDir,
    memoryPrivacy: 'file-only',
    initialized: true,
    configDiagnostics: [],
  };
}

export function serializeOsmatHomeMetadata(layout: OsmatHomeLayout | null) {
  if (layout) {
    return {
      rootDir: layout.rootDir,
      configFile: layout.configFile,
      memoryDir: layout.memoryDir,
      skillsDir: layout.skillsDir,
      memoryPrivacy: layout.memoryPrivacy,
      initialized: layout.initialized,
      configDiagnostics: layout.configDiagnostics.map((d) => ({ ...d })),
    };
  }
  const fallbackRoot = resolveDefaultOsmatHomeDir();
  return {
    rootDir: fallbackRoot,
    configFile: `${fallbackRoot}/config.json`,
    memoryDir: `${fallbackRoot}/memory`,
    skillsDir: `${fallbackRoot}/skills`,
    memoryPrivacy: 'file-only' as const,
    initialized: false,
    configDiagnostics: [] as OsmatConfigDiagnostic[],
  };
}

const ASCII_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

const KNOWN_OSMAT_CONFIG_KEYS = new Set<string>([
  '$schema',
  'version',
  'defaultModelId',
  'defaultHarnessMode',
  'defaultExecutionPlane',
  'upstreamBaseUrl',
  'agentHubBaseUrl',
  'smartPcActiveMute',
  'fcmEnabled',
  'notificationsEnabled',
  'autoApprove',
  'memoryPrivacy',
  'paths',
  'updatedAt',
]);

function formatConfigDiagnostic(d: OsmatConfigDiagnostic): string {
  return d.field ? `${d.field} (${d.code}): ${d.message}` : `${d.code}: ${d.message}`;
}

export function readOsmatMemoryFileSafe(
  filePath: string,
  diagnostics?: OsmatConfigDiagnostic[],
  field?: string,
): string | null {
  const diagField = field ?? basename(filePath);
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      const diagnostic: OsmatConfigDiagnostic = {
        code: 'MEMORY_PATH_NOT_FILE',
        field: diagField,
        message: 'memory path is not a regular file',
      };
      diagnostics?.push(diagnostic);
      console.warn(`[osmat-home] Memory read warning (${filePath}): ${formatConfigDiagnostic(diagnostic)}`);
      return null;
    }
    return readFileSync(filePath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    const reason = code || (err instanceof Error ? err.message : String(err));
    const diagnostic: OsmatConfigDiagnostic = {
      code: 'MEMORY_READ_ERROR',
      field: diagField,
      message: `failed to read memory file (${reason})`,
    };
    diagnostics?.push(diagnostic);
    console.warn(`[osmat-home] Memory read warning (${filePath}): ${formatConfigDiagnostic(diagnostic)}`);
    return null;
  }
}

function validateConfigBaseUrl(
  field: 'upstreamBaseUrl' | 'agentHubBaseUrl',
  value: unknown,
  diagnostics: OsmatConfigDiagnostic[],
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    diagnostics.push({ code: 'INVALID_URL_TYPE', field, message: 'must be a string' });
    return undefined;
  }
  if (ASCII_CONTROL_CHAR_RE.test(value)) {
    diagnostics.push({ code: 'INVALID_URL_CONTROL_CHARS', field, message: 'must not contain ASCII control characters' });
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    diagnostics.push({ code: 'INVALID_URL', field, message: 'must be a valid http(s) URL' });
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    diagnostics.push({ code: 'INVALID_URL_SCHEME', field, message: 'must use http: or https: scheme' });
    return undefined;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    diagnostics.push({ code: 'INVALID_URL_CREDENTIALS', field, message: 'must not contain embedded credentials' });
    return undefined;
  }
  if (parsed.port === '3430') {
    diagnostics.push({
      code: 'FORBIDDEN_CONTROL_PLANE_PORT',
      field,
      message: 'port 3430 is reserved for the Magpie control plane and cannot be used',
    });
    return undefined;
  }
  return trimmed;
}

export function readOsmatConfigOverrides(layout: OsmatHomeLayout): Partial<ProductSettings> | null {
  layout.configDiagnostics = [];
  if (!existsSync(layout.configFile)) return null;
  const recordFatal = (diagnostic: OsmatConfigDiagnostic): null => {
    layout.configDiagnostics = [diagnostic];
    console.warn(`[osmat-home] config.json validation warning (${layout.configFile}): ${formatConfigDiagnostic(diagnostic)}`);
    return null;
  };
  let rawText: string;
  try {
    rawText = readFileSync(layout.configFile, 'utf8').trim();
  } catch {
    return recordFatal({ code: 'CONFIG_READ_ERROR', message: 'Failed to read config.json' });
  }
  if (!rawText) {
    return recordFatal({ code: 'CONFIG_INVALID_JSON', message: 'config.json is empty' });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return recordFatal({ code: 'CONFIG_INVALID_JSON', message: 'Failed to parse config.json as JSON' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return recordFatal({ code: 'CONFIG_INVALID_ROOT', message: 'Expected JSON object' });
  }

  const raw = parsed as Record<string, unknown>;
  const diagnostics: OsmatConfigDiagnostic[] = [];
  const out: Partial<ProductSettings> = {};

  for (const key of Object.keys(raw)) {
    if (!KNOWN_OSMAT_CONFIG_KEYS.has(key)) {
      diagnostics.push({
        code: 'UNKNOWN_CONFIG_KEY',
        field: key,
        message: 'unknown top-level config key is ignored',
      });
    }
  }

  if (raw.defaultModelId !== undefined) {
    if (typeof raw.defaultModelId === 'string' && !ASCII_CONTROL_CHAR_RE.test(raw.defaultModelId)) {
      out.defaultModelId = raw.defaultModelId.trim();
    } else {
      diagnostics.push({
        code: 'INVALID_MODEL_ID',
        field: 'defaultModelId',
        message: 'must be a string without ASCII control characters',
      });
    }
  }
  if (raw.defaultHarnessMode !== undefined) {
    if (typeof raw.defaultHarnessMode === 'string' && VALID_MODES.has(raw.defaultHarnessMode as HarnessMode)) {
      out.defaultHarnessMode = raw.defaultHarnessMode as HarnessMode;
    } else {
      diagnostics.push({
        code: 'INVALID_HARNESS_MODE',
        field: 'defaultHarnessMode',
        message: `must be one of ${Array.from(VALID_MODES).join(', ')}`,
      });
    }
  }
  if (raw.defaultExecutionPlane !== undefined) {
    if (typeof raw.defaultExecutionPlane === 'string' && VALID_PLANES.has(raw.defaultExecutionPlane as ExecutionPlane)) {
      out.defaultExecutionPlane = raw.defaultExecutionPlane as ExecutionPlane;
    } else {
      diagnostics.push({
        code: 'INVALID_EXECUTION_PLANE',
        field: 'defaultExecutionPlane',
        message: `must be one of ${Array.from(VALID_PLANES).join(', ')}`,
      });
    }
  }
  const upstreamBaseUrl = validateConfigBaseUrl('upstreamBaseUrl', raw.upstreamBaseUrl, diagnostics);
  if (upstreamBaseUrl !== undefined) out.upstreamBaseUrl = upstreamBaseUrl;
  const agentHubBaseUrl = validateConfigBaseUrl('agentHubBaseUrl', raw.agentHubBaseUrl, diagnostics);
  if (agentHubBaseUrl !== undefined) out.agentHubBaseUrl = agentHubBaseUrl;
  if (raw.smartPcActiveMute !== undefined) {
    if (typeof raw.smartPcActiveMute === 'boolean') {
      out.smartPcActiveMute = raw.smartPcActiveMute;
    } else {
      diagnostics.push({ code: 'INVALID_BOOLEAN', field: 'smartPcActiveMute', message: 'must be a boolean' });
    }
  }
  if (raw.fcmEnabled !== undefined) {
    if (typeof raw.fcmEnabled === 'boolean') {
      out.fcmEnabled = raw.fcmEnabled;
    } else {
      diagnostics.push({ code: 'INVALID_BOOLEAN', field: 'fcmEnabled', message: 'must be a boolean' });
    }
  }
  if (raw.notificationsEnabled !== undefined) {
    if (typeof raw.notificationsEnabled === 'boolean') {
      out.notificationsEnabled = raw.notificationsEnabled;
    } else {
      diagnostics.push({ code: 'INVALID_BOOLEAN', field: 'notificationsEnabled', message: 'must be a boolean' });
    }
  }
  if (raw.autoApprove !== undefined) {
    if (raw.autoApprove && typeof raw.autoApprove === 'object' && !Array.isArray(raw.autoApprove)) {
      out.autoApprove = normalizeAutoApproveSettings(raw.autoApprove);
    } else {
      diagnostics.push({ code: 'INVALID_OBJECT', field: 'autoApprove', message: 'must be an object of boolean flags' });
    }
  }

  layout.configDiagnostics = diagnostics;
  if (diagnostics.length > 0) {
    console.warn(`[osmat-home] config.json validation warning (${layout.configFile}): ${diagnostics.map(formatConfigDiagnostic).join('; ')}`);
  }
  return out;
}

export function syncOsmatConfigFile(layout: OsmatHomeLayout, settings: ProductSettings): void {
  const payload: OsmatConfigFileSchema = {
    $schema: 'osmat.config.v1',
    version: '1.0',
    defaultModelId: settings.defaultModelId,
    defaultHarnessMode: settings.defaultHarnessMode,
    defaultExecutionPlane: settings.defaultExecutionPlane,
    upstreamBaseUrl: settings.upstreamBaseUrl,
    agentHubBaseUrl: settings.agentHubBaseUrl,
    smartPcActiveMute: settings.smartPcActiveMute,
    fcmEnabled: settings.fcmEnabled,
    notificationsEnabled: settings.notificationsEnabled,
    autoApprove: normalizeAutoApproveSettings(settings.autoApprove),
    memoryPrivacy: 'file-only',
    paths: {
      memoryDir: 'memory',
      skillsDir: 'skills',
    },
    updatedAt: new Date().toISOString(),
  };
  writeAtomicUtf8Sync(layout.configFile, `${JSON.stringify(payload, null, 2)}\n`, false);
  layout.configDiagnostics = [];
}

export function ensureOsmatHomeLayout(
  rootDir: string,
  initialSettings?: ProductSettings,
): OsmatHomeLayout {
  const layout = buildOsmatHomeLayout(rootDir);
  mkdirSync(layout.rootDir, { recursive: true });
  mkdirSync(layout.memoryDir, { recursive: true });
  mkdirSync(layout.skillsDir, { recursive: true });
  mkdirSync(layout.commandsDir, { recursive: true });
  mkdirSync(layout.runnerDir, { recursive: true });

  // Migrate legacy root MEMORY.md / USER.md into memory/ if present
  const legacyMemory = join(layout.rootDir, 'MEMORY.md');
  const legacyUser = join(layout.rootDir, 'USER.md');
  if (!existsSync(layout.memoryFile)) {
    const seed = readOsmatMemoryFileSafe(legacyMemory, layout.configDiagnostics, 'MEMORY.md') ?? '';
    writeAtomicUtf8Sync(layout.memoryFile, seed, true);
  }
  if (!existsSync(layout.userMemoryFile)) {
    const seed = readOsmatMemoryFileSafe(legacyUser, layout.configDiagnostics, 'USER.md') ?? '';
    writeAtomicUtf8Sync(layout.userMemoryFile, seed, true);
  }

  const skillsReadme = join(layout.skillsDir, 'README.md');
  if (!existsSync(skillsReadme)) {
    writeAtomicUtf8Sync(skillsReadme, SKILLS_README_CONTENT, false);
  }

  if (!existsSync(layout.configFile) && initialSettings) {
    syncOsmatConfigFile(layout, initialSettings);
  }

  return layout;
}

export function openOsmatHomeInExplorer(rootDir: string): Promise<{ ok: boolean; error?: string }> {
  const canonical = resolve(rootDir);
  if (!existsSync(canonical)) {
    mkdirSync(canonical, { recursive: true });
  }
  const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  return new Promise((resolveDone) => {
    try {
      const child = execFile(cmd, [canonical], { windowsHide: true }, (err) => {
        // explorer.exe on Windows frequently exits with code 1 even when opening the folder cleanly
        if (err && process.platform !== 'win32') {
          resolveDone({ ok: false, error: err.message });
          return;
        }
        resolveDone({ ok: true });
      });
      child.unref();
    } catch (err) {
      resolveDone({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/** Written into the folder of a skill installed from a Git repository. */
export const SKILL_ORIGIN_FILE = '.osmat-origin.json';

const VALID_SKILL_CATS = new Set<SkillCategory>(['mobile', 'code', 'desktop', 'devops', 'custom']);

export function sanitizeSkillSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'custom-skill';
}

/** Lines with the indentation of the first one removed; what is still indented belongs to the key above it. */
function frontmatterLines(frontmatter: string): string[] {
  const indent = /^[ \t]*/.exec(frontmatter)![0];
  return frontmatter.split('\n').map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line));
}

function parseSkillFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const lf = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const meta: Record<string, string> = {};
  let body = lf.trim();
  if (lf.startsWith('---\n')) {
    const endIdx = lf.indexOf('\n---', 4);
    if (endIdx !== -1) {
      const fm = lf.slice(4, endIdx);
      body = lf.slice(endIdx + 4).trim();
      const lines = frontmatterLines(fm);
      for (const [index, line] of lines.entries()) {
        if (/^\s/.test(line)) continue;
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const k = line.slice(0, colon).trim().toLowerCase();
        let v = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
        if (/^[>|][-+]?$/.test(v)) {
          const rest = lines.slice(index + 1);
          const end = rest.findIndex((next) => /^\S/.test(next));
          v = rest.slice(0, end === -1 ? undefined : end).map((next) => next.trim()).filter(Boolean).join(' ');
        }
        if (k && v) meta[k] = v;
      }
    }
  }
  return { meta, body };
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

function isRelativeSubpath(skillsRootReal: string, targetReal: string): boolean {
  const rel = relative(skillsRootReal, targetReal);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel));
}

function isWithinSkillsRoot(skillsRootReal: string, targetPath: string): boolean {
  try {
    return isRelativeSubpath(skillsRootReal, realpathSync(targetPath));
  } catch {
    return false;
  }
}

async function isWithinSkillsRootAsync(skillsRootReal: string, targetPath: string): Promise<boolean> {
  try {
    return isRelativeSubpath(skillsRootReal, await realpath(targetPath));
  } catch {
    return false;
  }
}

interface DiskSkillCandidate {
  filePath: string;
  fallbackId: string;
  isNested: boolean;
}

function collectDiskSkillCandidates(skillsDir: string): { rootReal: string; candidates: DiskSkillCandidate[] } | null {
  if (!skillsDir || !existsSync(skillsDir)) return null;
  let rootReal: string;
  try {
    rootReal = realpathSync(skillsDir);
  } catch {
    return null;
  }
  const candidates: DiskSkillCandidate[] = [];
  try {
    const entries = readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.md') && ent.name.toLowerCase() !== 'readme.md') {
        const filePath = join(skillsDir, ent.name);
        if (isWithinSkillsRoot(rootReal, filePath)) {
          candidates.push({ filePath, fallbackId: basename(ent.name, '.md'), isNested: false });
        }
      } else if (ent.isDirectory()) {
        const nested = join(skillsDir, ent.name, 'SKILL.md');
        if (existsSync(nested) && isWithinSkillsRoot(rootReal, nested)) {
          candidates.push({ filePath: nested, fallbackId: ent.name, isNested: true });
        }
      }
    }
  } catch { /* ignore */ }
  return { rootReal, candidates };
}

/** Fast stat-only signature for detecting disk skill additions, edits, and deletions without reading file bodies. */
export function computeDiskSkillsSignature(skillsDir: string): string {
  const collected = collectDiskSkillCandidates(skillsDir);
  if (!collected || collected.candidates.length === 0) return 'empty';
  const parts: string[] = [];
  for (const cand of collected.candidates) {
    try {
      const st = statSync(cand.filePath);
      if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
      parts.push(`${cand.filePath}|${st.size}|${st.mtimeMs}`);
    } catch { /* ignore */ }
  }
  return parts.length > 0 ? parts.join('\n') : 'empty';
}

async function collectDiskSkillCandidatesAsync(
  skillsDir: string,
): Promise<{ rootReal: string; candidates: DiskSkillCandidate[] } | null> {
  if (!skillsDir) return null;
  let rootReal: string;
  try {
    rootReal = await realpath(skillsDir);
  } catch {
    return null;
  }
  const candidates: DiskSkillCandidate[] = [];
  try {
    const entries = (await readdir(skillsDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.md') && ent.name.toLowerCase() !== 'readme.md') {
        const filePath = join(skillsDir, ent.name);
        if (await isWithinSkillsRootAsync(rootReal, filePath)) {
          candidates.push({ filePath, fallbackId: basename(ent.name, '.md'), isNested: false });
        }
      } else if (ent.isDirectory()) {
        const nested = join(skillsDir, ent.name, 'SKILL.md');
        if (await isWithinSkillsRootAsync(rootReal, nested)) {
          candidates.push({ filePath: nested, fallbackId: ent.name, isNested: true });
        }
      }
    }
  } catch { /* ignore */ }
  return { rootReal, candidates };
}

/** Async stat-only signature for detecting disk skill additions, edits, and deletions without blocking the event loop. */
export async function computeDiskSkillsSignatureAsync(skillsDir: string): Promise<string> {
  const collected = await collectDiskSkillCandidatesAsync(skillsDir);
  if (!collected || collected.candidates.length === 0) return 'empty';
  const parts: string[] = [];
  for (const cand of collected.candidates) {
    try {
      const st = await stat(cand.filePath);
      if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
      parts.push(`${cand.filePath}|${st.size}|${st.mtimeMs}`);
    } catch { /* ignore */ }
  }
  return parts.length > 0 ? parts.join('\n') : 'empty';
}

function matchesSkillFileId(filePath: string, fallbackId: string, slug: string): boolean {
  try {
    return extractFrontmatterSkillId(readFileSync(filePath, 'utf8'), fallbackId) === slug;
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
  if (!skillsDir || !existsSync(skillsDir)) return null;
  let rootReal: string;
  try {
    rootReal = realpathSync(skillsDir);
  } catch {
    return null;
  }
  const slug = sanitizeSkillSlug(skillId);
  const directNested = join(skillsDir, slug, 'SKILL.md');
  if (existsSync(directNested) && isWithinSkillsRoot(rootReal, directNested) && matchesSkillFileId(directNested, slug, slug)) {
    return directNested;
  }
  const directFlat = join(skillsDir, `${slug}.md`);
  if (existsSync(directFlat) && isWithinSkillsRoot(rootReal, directFlat) && matchesSkillFileId(directFlat, slug, slug)) {
    return directFlat;
  }

  const collected = collectDiskSkillCandidates(skillsDir);
  if (!collected) return null;
  let flatFallback: string | null = null;
  for (const cand of collected.candidates) {
    if (!matchesSkillFileId(cand.filePath, cand.fallbackId, slug)) continue;
    if (cand.isNested) return cand.filePath;
    if (!flatFallback) flatFallback = cand.filePath;
  }
  return flatFallback;
}

/** Loads custom Markdown playbooks from `<skillsDir>/<name>.md` (excluding README.md) and `<skillsDir>/<name>/SKILL.md`. */
export function loadDiskSkillsFromOsmatHome(
  skillsDir: string,
  source: 'global' | 'project' = 'global',
): SkillDocument[] {
  const collected = collectDiskSkillCandidates(skillsDir);
  if (!collected) return [];
  const out: SkillDocument[] = [];
  const seen = new Set<string>();
  for (const cand of collected.candidates) {
    try {
      const st = statSync(cand.filePath);
      if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
      const parsed = parseSkillMarkdownFile(readFileSync(cand.filePath, 'utf8'), cand.fallbackId, st.mtime.toISOString(), source);
      if (parsed && !seen.has(parsed.id)) {
        seen.add(parsed.id);
        out.push(cand.isNested ? { ...parsed, directory: resolve(dirname(cand.filePath)) } : parsed);
      }
    } catch { /* ignore unreadable skill file */ }
  }
  return out;
}

/** Async loader for custom Markdown playbooks from `<skillsDir>/<name>.md` and `<skillsDir>/<name>/SKILL.md`. */
export async function loadDiskSkillsFromOsmatHomeAsync(
  skillsDir: string,
  source: 'global' | 'project' = 'global',
): Promise<SkillDocument[]> {
  const collected = await collectDiskSkillCandidatesAsync(skillsDir);
  if (!collected) return [];
  const out: SkillDocument[] = [];
  const seen = new Set<string>();
  for (const cand of collected.candidates) {
    try {
      const st = await stat(cand.filePath);
      if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
      const raw = await readFile(cand.filePath, 'utf8');
      const parsed = parseSkillMarkdownFile(raw, cand.fallbackId, st.mtime.toISOString(), source);
      if (parsed && !seen.has(parsed.id)) {
        seen.add(parsed.id);
        out.push(cand.isNested ? { ...parsed, directory: resolve(dirname(cand.filePath)) } : parsed);
      }
    } catch { /* ignore unreadable skill file */ }
  }
  return out;
}

export function writeCustomSkillToOsmatHome(skillsDir: string, skill: SkillDocument): void {
  if (!skillsDir || skill.builtin || skill.source === 'project') return;
  try {
    mkdirSync(skillsDir, { recursive: true });
    const slug = sanitizeSkillSlug(skill.id);
    const fm = [
      '---',
      `id: ${slug}`,
      `name: ${skill.name.replace(/\r?\n/g, ' ')}`,
      `category: ${skill.category}`,
      `summary: ${skill.summary.replace(/\r?\n/g, ' ')}`,
      `autoLoad: ${skill.autoLoad ? 'true' : 'false'}`,
      `enabled: ${skill.enabled ? 'true' : 'false'}`,
      ...(skill.requiresTools.length > 0 ? [`requiresTools: ${skill.requiresTools.join(',')}`] : []),
      '---',
      '',
      skill.content.replace(/\r\n/g, '\n').trimEnd(),
      '',
    ].join('\n');
    const existingTarget = resolveExistingSkillFilePath(skillsDir, skill.id);
    writeAtomicUtf8Sync(existingTarget ?? allocateSkillFilePath(skillsDir, slug), fm, false);
  } catch { /* non-fatal disk mirror */ }
}

export function removeCustomSkillFromOsmatHome(skillsDir: string, skillId: string): void {
  const collected = collectDiskSkillCandidates(skillsDir);
  if (!collected) return;
  const slug = sanitizeSkillSlug(skillId);
  const bundledDir = join(skillsDir, slug);
  const bundledSkill = join(bundledDir, 'SKILL.md');
  if (
    existsSync(join(bundledDir, SKILL_ORIGIN_FILE)) &&
    existsSync(bundledSkill) &&
    isWithinSkillsRoot(collected.rootReal, bundledSkill) &&
    matchesSkillFileId(bundledSkill, slug, slug)
  ) {
    try {
      rmSync(bundledDir, { recursive: true, force: true });
      return;
    } catch { /* non-fatal; continue scanning other matches */ }
  }
  for (const cand of collected.candidates) {
    if (!matchesSkillFileId(cand.filePath, cand.fallbackId, slug)) continue;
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
