/**
 * Osmat Standard Agent Home Directory (`.Osmat/`) Layout & Config Sync (`osmat-home.ts`).
 * Mirrors standard local agent conventions (`~/.Osmat/config.json`, `memory/`, `skills/`):
 * - Keeps agent memory files (`memory/MEMORY.md`, `memory/USER.md`) strictly local for file-based inspection.
 * - Syncs non-secret configuration to `config.json` (never writes plaintext API keys, tokens, or cookies).
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync } from 'node:fs';
import { homedir } from 'node:os';
import { createConnection } from 'node:net';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import type { ExecutionPlane, HarnessMode, SkillCategory, SkillDocument } from '@osmat/protocol';
import { scanSkillContent } from '@osmat/harness';
import {
  VALID_MODES,
  VALID_PLANES,
  type ProductSettings,
} from './product-store-helpers.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';

export interface OsmatHomeLayout {
  rootDir: string;
  configFile: string;
  memoryDir: string;
  memoryFile: string;
  userMemoryFile: string;
  skillsDir: string;
  runnerDir: string;
  memoryPrivacy: 'file-only';
  initialized: boolean;
}

export interface LegacyRunnerMigrationResult {
  ok: true;
  targetDir: string;
  migratedFiles: string[];
  skippedFiles: string[];
}

export interface OsmatConfigFileSchema {
  $schema: 'osmat.config.v1';
  version: string;
  defaultModelId: string;
  defaultHarnessMode: HarnessMode;
  defaultExecutionPlane: ExecutionPlane;
  upstreamBaseUrl: string;
  agentHubBaseUrl: string;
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
  const runnerDir = join(absRoot, 'runner');
  return {
    rootDir: absRoot,
    configFile: join(absRoot, 'config.json'),
    memoryDir,
    memoryFile: join(memoryDir, 'MEMORY.md'),
    userMemoryFile: join(memoryDir, 'USER.md'),
    skillsDir,
    runnerDir,
    memoryPrivacy: 'file-only',
    initialized: true,
  };
}

export interface OsmatConfigDiagnostic {
  field?: string;
  code: string;
  message: string;
}

export interface OsmatConfigOverridesResult {
  overrides: Partial<ProductSettings> | null;
  diagnostics: OsmatConfigDiagnostic[];
}

const ASCII_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

function validateConfigBaseUrl(
  field: 'upstreamBaseUrl' | 'agentHubBaseUrl',
  value: unknown,
  diagnostics: OsmatConfigDiagnostic[],
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    diagnostics.push({ field, code: 'INVALID_URL_TYPE', message: `${field} must be a string` });
    return undefined;
  }
  if (ASCII_CONTROL_CHAR_RE.test(value)) {
    diagnostics.push({
      field,
      code: 'INVALID_URL_CONTROL_CHARS',
      message: `${field} must not contain ASCII control characters`,
    });
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    diagnostics.push({ field, code: 'INVALID_URL', message: `${field} must be a valid http(s) URL` });
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    diagnostics.push({
      field,
      code: 'INVALID_URL_SCHEME',
      message: `${field} must use http: or https: scheme`,
    });
    return undefined;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    diagnostics.push({
      field,
      code: 'INVALID_URL_CREDENTIALS',
      message: `${field} must not contain embedded credentials`,
    });
    return undefined;
  }
  return trimmed;
}

export function readOsmatConfigOverridesWithDiagnostics(layout: OsmatHomeLayout): OsmatConfigOverridesResult {
  if (!existsSync(layout.configFile)) {
    return { overrides: null, diagnostics: [] };
  }
  const diagnostics: OsmatConfigDiagnostic[] = [];
  let rawText: string;
  try {
    rawText = readFileSync(layout.configFile, 'utf8').trim();
  } catch {
    diagnostics.push({ code: 'CONFIG_READ_ERROR', message: 'Failed to read config.json' });
    return { overrides: null, diagnostics };
  }
  if (!rawText) {
    diagnostics.push({ code: 'CONFIG_INVALID_JSON', message: 'config.json is empty or malformed JSON' });
    return { overrides: null, diagnostics };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    diagnostics.push({ code: 'CONFIG_INVALID_JSON', message: 'Failed to parse config.json as JSON' });
    return { overrides: null, diagnostics };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    diagnostics.push({ code: 'CONFIG_INVALID_ROOT', message: 'Expected config.json root to be a JSON object' });
    return { overrides: null, diagnostics };
  }

  const raw = parsed as Record<string, unknown>;
  const out: Partial<ProductSettings> = {};

  if (raw.defaultModelId !== undefined) {
    if (typeof raw.defaultModelId === 'string' && !ASCII_CONTROL_CHAR_RE.test(raw.defaultModelId)) {
      out.defaultModelId = raw.defaultModelId.trim();
    } else {
      diagnostics.push({
        field: 'defaultModelId',
        code: 'INVALID_MODEL_ID',
        message: 'defaultModelId must be a string without ASCII control characters',
      });
    }
  }

  if (raw.defaultHarnessMode !== undefined) {
    if (typeof raw.defaultHarnessMode === 'string' && VALID_MODES.has(raw.defaultHarnessMode as HarnessMode)) {
      out.defaultHarnessMode = raw.defaultHarnessMode as HarnessMode;
    } else {
      diagnostics.push({
        field: 'defaultHarnessMode',
        code: 'INVALID_HARNESS_MODE',
        message: `defaultHarnessMode must be one of: ${Array.from(VALID_MODES).join(', ')}`,
      });
    }
  }

  if (raw.defaultExecutionPlane !== undefined) {
    if (typeof raw.defaultExecutionPlane === 'string' && VALID_PLANES.has(raw.defaultExecutionPlane as ExecutionPlane)) {
      out.defaultExecutionPlane = raw.defaultExecutionPlane as ExecutionPlane;
    } else {
      diagnostics.push({
        field: 'defaultExecutionPlane',
        code: 'INVALID_EXECUTION_PLANE',
        message: `defaultExecutionPlane must be one of: ${Array.from(VALID_PLANES).join(', ')}`,
      });
    }
  }

  const upstreamBaseUrl = validateConfigBaseUrl('upstreamBaseUrl', raw.upstreamBaseUrl, diagnostics);
  if (upstreamBaseUrl !== undefined) out.upstreamBaseUrl = upstreamBaseUrl;

  const agentHubBaseUrl = validateConfigBaseUrl('agentHubBaseUrl', raw.agentHubBaseUrl, diagnostics);
  if (agentHubBaseUrl !== undefined) out.agentHubBaseUrl = agentHubBaseUrl;

  return { overrides: out, diagnostics };
}

export function readOsmatConfigOverrides(layout: OsmatHomeLayout): Partial<ProductSettings> | null {
  const { overrides, diagnostics } = readOsmatConfigOverridesWithDiagnostics(layout);
  if (diagnostics.length > 0) {
    const summary = diagnostics
      .map((d) => (d.field ? `${d.field} (${d.code}): ${d.message}` : `${d.code}: ${d.message}`))
      .join('; ');
    console.warn(`[osmat-home] config.json validation warning (${layout.configFile}): ${summary}`);
  }
  return overrides;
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
    memoryPrivacy: 'file-only',
    paths: {
      memoryDir: 'memory',
      skillsDir: 'skills',
    },
    updatedAt: new Date().toISOString(),
  };
  writeAtomicUtf8Sync(layout.configFile, `${JSON.stringify(payload, null, 2)}\n`, false);
}

export function ensureOsmatHomeLayout(
  rootDir: string,
  initialSettings?: ProductSettings,
): OsmatHomeLayout {
  const layout = buildOsmatHomeLayout(rootDir);
  mkdirSync(layout.rootDir, { recursive: true });
  mkdirSync(layout.memoryDir, { recursive: true });
  mkdirSync(layout.skillsDir, { recursive: true });
  mkdirSync(layout.runnerDir, { recursive: true });

  // Migrate legacy root MEMORY.md / USER.md into memory/ if present
  const legacyMemory = join(layout.rootDir, 'MEMORY.md');
  const legacyUser = join(layout.rootDir, 'USER.md');
  if (!existsSync(layout.memoryFile)) {
    const seed = existsSync(legacyMemory) ? readFileSync(legacyMemory, 'utf8') : '';
    writeAtomicUtf8Sync(layout.memoryFile, seed, true);
  }
  if (!existsSync(layout.userMemoryFile)) {
    const seed = existsSync(legacyUser) ? readFileSync(legacyUser, 'utf8') : '';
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

export function isFileStrictlyNewer(
  candidatePath: string,
  baselinePath: string,
  toleranceMs = 50,
): boolean {
  try {
    const cand = statSync(candidatePath).mtimeMs;
    const base = statSync(baselinePath).mtimeMs;
    return cand - base >= toleranceMs;
  } catch {
    return false;
  }
}

/** Only reuse a listening local app-server. A stale state file must not start a new one. */
export async function liveCodexEndpoint(legacyDir: string): Promise<string | null> {
  if (process.env.AGENTHUB_CODEX_REMOTE !== undefined || process.env.AGENTHUB_CODEX_SHARED !== undefined) return null;
  const path = process.env.AGENTHUB_CODEX_SHARED_STATE || join(legacyDir, 'codex-shared.json');
  const url = readJsonFileSafe<{ listen_url?: unknown }>(path)?.listen_url;
  if (typeof url !== 'string' || !/^ws:\/\/127\.0\.0\.1:\d{1,5}$/.test(url)) return null;
  const port = Number(url.slice(url.lastIndexOf(':') + 1));
  if (!port || port > 65535) return null;
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = (endpoint: string | null) => {
      socket.destroy();
      resolve(endpoint);
    };
    socket.setTimeout(250, () => finish(null));
    socket.once('error', () => finish(null));
    socket.once('connect', () => finish(url));
  });
}

export function migrateLegacyRunnerConfig(
  osmatHomeDir: string,
  legacyAgentHubDir = join(homedir(), '.agenthub'),
): LegacyRunnerMigrationResult {
  const targetDir = join(resolve(osmatHomeDir), 'runner');
  mkdirSync(targetDir, { recursive: true });
  const migratedFiles: string[] = [];
  const skippedFiles: string[] = [];
  for (const name of ['identity.json', 'device.json', 'binding.json']) {
    const src = join(resolve(legacyAgentHubDir), name);
    const dst = join(targetDir, name);
    if (!existsSync(src)) continue;
    if (existsSync(dst) && !isFileStrictlyNewer(src, dst)) {
      skippedFiles.push(name);
      continue;
    }
    try {
      copyFileSync(src, dst);
      try {
        const srcStat = statSync(src);
        const dstStat = statSync(dst);
        if (srcStat.mtimeMs > dstStat.mtimeMs) {
          utimesSync(dst, srcStat.atime, srcStat.mtime);
        }
      } catch {
        /* best-effort mtime alignment */
      }
      migratedFiles.push(name);
    } catch {
      skippedFiles.push(name);
    }
  }
  return { ok: true, targetDir, migratedFiles, skippedFiles };
}

/**
 * Persists strictly non-secret gateway endpoint alignment into `~/.Osmat/runner/gateway-sync.json`
 * after Osmat signs in so `osmat-runner` stays aware of the active cloud relay without double login.
 */
export function syncRunnerGatewayHint(osmatHomeDir: string, gatewayUrl: string): void {
  const cleanUrl = gatewayUrl.trim().replace(/\/+$/, '');
  if (!cleanUrl) return;
  try {
    const runnerDir = join(resolve(osmatHomeDir), 'runner');
    mkdirSync(runnerDir, { recursive: true });
    writeAtomicUtf8Sync(
      join(runnerDir, 'gateway-sync.json'),
      `${JSON.stringify({ gatewayUrl: cleanUrl, source: 'osmat-login', syncedAt: new Date().toISOString() }, null, 2)}\n`,
      false,
    );
  } catch {
    /* non-fatal best-effort metadata sync */
  }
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

const VALID_SKILL_CATS = new Set<SkillCategory>(['mobile', 'code', 'desktop', 'devops', 'custom']);

function sanitizeSkillSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'custom-skill';
}

function parseSkillMarkdownFile(raw: string, fallbackId: string, updatedAt: string): SkillDocument | null {
  const lf = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let meta: Record<string, string> = {};
  let body = lf.trim();
  if (lf.startsWith('---\n')) {
    const endIdx = lf.indexOf('\n---', 4);
    if (endIdx !== -1) {
      const fm = lf.slice(4, endIdx);
      body = lf.slice(endIdx + 4).trim();
      for (const line of fm.split('\n')) {
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const k = line.slice(0, colon).trim().toLowerCase();
        const v = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
        if (k && v) meta[k] = v;
      }
    }
  }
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
    autoLoad, builtin: false, requiresTools, content: body,
    scanStatus: scan.status, scanFindings: scan.findings, updatedAt,
  };
}

function isWithinSkillsRoot(skillsRootReal: string, targetPath: string): boolean {
  try {
    const targetReal = realpathSync(targetPath);
    const rel = relative(skillsRootReal, targetReal);
    return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel));
  } catch {
    return false;
  }
}

/** Loads custom Markdown playbooks from `~/.Osmat/skills/<name>.md` (excluding README.md) and `~/.Osmat/skills/<name>/SKILL.md`. */
export function loadDiskSkillsFromOsmatHome(skillsDir: string): SkillDocument[] {
  if (!skillsDir || !existsSync(skillsDir)) return [];
  let skillsRootReal: string;
  try {
    skillsRootReal = realpathSync(skillsDir);
  } catch {
    return [];
  }
  const out: SkillDocument[] = [];
  const seen = new Set<string>();
  try {
    for (const ent of readdirSync(skillsDir, { withFileTypes: true })) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
      let filePath: string | null = null;
      let fallbackId = '';
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.md') && ent.name.toLowerCase() !== 'readme.md') {
        filePath = join(skillsDir, ent.name);
        fallbackId = basename(ent.name, '.md');
      } else if (ent.isDirectory()) {
        const nested = join(skillsDir, ent.name, 'SKILL.md');
        if (existsSync(nested)) {
          filePath = nested;
          fallbackId = ent.name;
        }
      }
      if (!filePath || !isWithinSkillsRoot(skillsRootReal, filePath)) continue;
      try {
        const st = statSync(filePath);
        if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
        const parsed = parseSkillMarkdownFile(readFileSync(filePath, 'utf8'), fallbackId, st.mtime.toISOString());
        if (parsed && !seen.has(parsed.id)) {
          seen.add(parsed.id);
          out.push(parsed);
        }
      } catch { /* ignore unreadable skill file */ }
    }
  } catch { /* ignore */ }
  return out;
}

export function writeCustomSkillToOsmatHome(skillsDir: string, skill: SkillDocument): void {
  if (!skillsDir || skill.builtin) return;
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
    writeAtomicUtf8Sync(join(skillsDir, `${slug}.md`), fm, false);
  } catch { /* non-fatal disk mirror */ }
}

export function removeCustomSkillFromOsmatHome(skillsDir: string, skillId: string): void {
  if (!skillsDir || !existsSync(skillsDir)) return;
  const slug = sanitizeSkillSlug(skillId);
  try {
    const flatFile = join(skillsDir, `${slug}.md`);
    if (existsSync(flatFile)) rmSync(flatFile, { force: true });
    for (const ent of readdirSync(skillsDir, { withFileTypes: true })) {
      if (ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.md') && ent.name.toLowerCase() !== 'readme.md') {
        const full = join(skillsDir, ent.name);
        const byName = sanitizeSkillSlug(basename(ent.name, '.md')) === slug;
        const parsed = byName ? null : parseSkillMarkdownFile(readFileSync(full, 'utf8'), basename(ent.name, '.md'), '');
        if (byName || parsed?.id === slug) rmSync(full, { force: true });
      } else if (ent.isDirectory()) {
        const nested = join(skillsDir, ent.name, 'SKILL.md');
        if (!existsSync(nested)) continue;
        const byName = sanitizeSkillSlug(ent.name) === slug;
        const parsed = byName ? null : parseSkillMarkdownFile(readFileSync(nested, 'utf8'), ent.name, '');
        if (byName || parsed?.id === slug) {
          rmSync(nested, { force: true });
          try {
            if (readdirSync(join(skillsDir, ent.name)).length === 0) {
              rmSync(join(skillsDir, ent.name), { recursive: true, force: true });
            }
          } catch { /* keep non-empty user folder */ }
        }
      }
    }
  } catch { /* non-fatal */ }
}

export function syncCustomSkillsWithOsmatHome(skillsDir: string, skills: readonly SkillDocument[]): void {
  if (!skillsDir) return;
  const customSkills = skills.filter((s) => !s.builtin);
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
