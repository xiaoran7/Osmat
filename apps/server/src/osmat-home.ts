/**
 * Osmat Standard Agent Home Directory (`.Osmat/`) Layout & Config Sync (`osmat-home.ts`).
 * Mirrors standard local agent conventions (`~/.Osmat/config.json`, `memory/`, `skills/`):
 * - Keeps agent memory files (`memory/MEMORY.md`, `memory/USER.md`) strictly local for file-based inspection.
 * - Syncs non-secret configuration to `config.json` (never writes plaintext API keys, tokens, or cookies).
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { createConnection } from 'node:net';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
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
  smartPcActiveMute?: boolean;
  fcmEnabled?: boolean;
  notificationsEnabled?: boolean;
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

const ASCII_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

function validateConfigBaseUrl(
  field: 'upstreamBaseUrl' | 'agentHubBaseUrl',
  value: unknown,
  warnings: string[],
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    warnings.push(`${field} (INVALID_URL_TYPE): must be a string`);
    return undefined;
  }
  if (ASCII_CONTROL_CHAR_RE.test(value)) {
    warnings.push(`${field} (INVALID_URL_CONTROL_CHARS): must not contain ASCII control characters`);
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    warnings.push(`${field} (INVALID_URL): must be a valid http(s) URL`);
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    warnings.push(`${field} (INVALID_URL_SCHEME): must use http: or https: scheme`);
    return undefined;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    warnings.push(`${field} (INVALID_URL_CREDENTIALS): must not contain embedded credentials`);
    return undefined;
  }
  return trimmed;
}

export function readOsmatConfigOverrides(layout: OsmatHomeLayout): Partial<ProductSettings> | null {
  if (!existsSync(layout.configFile)) return null;
  let rawText: string;
  try {
    rawText = readFileSync(layout.configFile, 'utf8').trim();
  } catch {
    console.warn(`[osmat-home] config.json validation warning (${layout.configFile}): CONFIG_READ_ERROR: Failed to read config.json`);
    return null;
  }
  if (!rawText) {
    console.warn(`[osmat-home] config.json validation warning (${layout.configFile}): CONFIG_INVALID_JSON: config.json is empty`);
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    console.warn(`[osmat-home] config.json validation warning (${layout.configFile}): CONFIG_INVALID_JSON: Failed to parse config.json as JSON`);
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.warn(`[osmat-home] config.json validation warning (${layout.configFile}): CONFIG_INVALID_ROOT: Expected JSON object`);
    return null;
  }

  const raw = parsed as Record<string, unknown>;
  const warnings: string[] = [];
  const out: Partial<ProductSettings> = {};

  if (raw.defaultModelId !== undefined) {
    if (typeof raw.defaultModelId === 'string' && !ASCII_CONTROL_CHAR_RE.test(raw.defaultModelId)) {
      out.defaultModelId = raw.defaultModelId.trim();
    } else {
      warnings.push('defaultModelId (INVALID_MODEL_ID): must be a string without ASCII control characters');
    }
  }
  if (raw.defaultHarnessMode !== undefined) {
    if (typeof raw.defaultHarnessMode === 'string' && VALID_MODES.has(raw.defaultHarnessMode as HarnessMode)) {
      out.defaultHarnessMode = raw.defaultHarnessMode as HarnessMode;
    } else {
      warnings.push(`defaultHarnessMode (INVALID_HARNESS_MODE): must be one of ${Array.from(VALID_MODES).join(', ')}`);
    }
  }
  if (raw.defaultExecutionPlane !== undefined) {
    if (typeof raw.defaultExecutionPlane === 'string' && VALID_PLANES.has(raw.defaultExecutionPlane as ExecutionPlane)) {
      out.defaultExecutionPlane = raw.defaultExecutionPlane as ExecutionPlane;
    } else {
      warnings.push(`defaultExecutionPlane (INVALID_EXECUTION_PLANE): must be one of ${Array.from(VALID_PLANES).join(', ')}`);
    }
  }
  const upstreamBaseUrl = validateConfigBaseUrl('upstreamBaseUrl', raw.upstreamBaseUrl, warnings);
  if (upstreamBaseUrl !== undefined) out.upstreamBaseUrl = upstreamBaseUrl;
  const agentHubBaseUrl = validateConfigBaseUrl('agentHubBaseUrl', raw.agentHubBaseUrl, warnings);
  if (agentHubBaseUrl !== undefined) out.agentHubBaseUrl = agentHubBaseUrl;
  if (raw.smartPcActiveMute !== undefined) {
    if (typeof raw.smartPcActiveMute === 'boolean') {
      out.smartPcActiveMute = raw.smartPcActiveMute;
    } else {
      warnings.push('smartPcActiveMute (INVALID_BOOLEAN): must be a boolean');
    }
  }
  if (raw.fcmEnabled !== undefined) {
    if (typeof raw.fcmEnabled === 'boolean') {
      out.fcmEnabled = raw.fcmEnabled;
    } else {
      warnings.push('fcmEnabled (INVALID_BOOLEAN): must be a boolean');
    }
  }
  if (raw.notificationsEnabled !== undefined) {
    if (typeof raw.notificationsEnabled === 'boolean') {
      out.notificationsEnabled = raw.notificationsEnabled;
    } else {
      warnings.push('notificationsEnabled (INVALID_BOOLEAN): must be a boolean');
    }
  }

  if (warnings.length > 0) {
    console.warn(`[osmat-home] config.json validation warning (${layout.configFile}): ${warnings.join('; ')}`);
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

export function readValidRunnerJson(
  filePath: string,
  requireDeviceId = false,
): { raw: string; data: Record<string, unknown> } | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const data = parsed as Record<string, unknown>;
    if (requireDeviceId && (typeof data.device_id !== 'string' || !data.device_id.trim())) {
      return null;
    }
    return { raw, data };
  } catch {
    return null;
  }
}

export function migrateLegacyRunnerConfigToDir(
  runnerDir: string,
  legacyAgentHubDir = join(homedir(), '.agenthub'),
): LegacyRunnerMigrationResult {
  const targetDir = resolve(runnerDir);
  const legacyDir = resolve(legacyAgentHubDir);
  mkdirSync(targetDir, { recursive: true });
  const migratedFiles: string[] = [];
  const skippedFiles: string[] = [];
  for (const name of ['identity.json', 'device.json', 'binding.json']) {
    const src = join(legacyDir, name);
    const dst = join(targetDir, name);
    if (!existsSync(src)) continue;
    if (src === dst) {
      skippedFiles.push(name);
      continue;
    }
    const isIdentity = name === 'identity.json';
    const validSrc = readValidRunnerJson(src, isIdentity);
    if (!validSrc) {
      skippedFiles.push(name);
      continue;
    }
    const validDst = readValidRunnerJson(dst, isIdentity);
    if (isIdentity && validDst) {
      skippedFiles.push(name);
      continue;
    }
    if (!isIdentity && validDst && !isFileStrictlyNewer(src, dst)) {
      skippedFiles.push(name);
      continue;
    }
    try {
      writeAtomicUtf8Sync(dst, validSrc.raw, false);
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

export function migrateLegacyRunnerConfig(
  osmatHomeDir: string,
  legacyAgentHubDir = join(homedir(), '.agenthub'),
): LegacyRunnerMigrationResult {
  return migrateLegacyRunnerConfigToDir(join(resolve(osmatHomeDir), 'runner'), legacyAgentHubDir);
}

/**
 * Persists strictly non-secret gateway endpoint alignment into `<runnerDir>/gateway-sync.json`
 * after Osmat signs in so `osmat-runner` stays aware of the active cloud relay without double login.
 */
export function syncRunnerGatewayHintToDir(runnerDir: string, gatewayUrl: string, authFingerprint?: string): void {
  const cleanUrl = gatewayUrl.trim().replace(/\/+$/, '');
  if (!cleanUrl) return;
  const cleanFp = authFingerprint?.trim() ?? '';
  try {
    const targetDir = resolve(runnerDir);
    mkdirSync(targetDir, { recursive: true });
    writeAtomicUtf8Sync(
      join(targetDir, 'gateway-sync.json'),
      `${JSON.stringify({ gatewayUrl: cleanUrl, ...(cleanFp ? { authFingerprint: cleanFp } : {}), source: 'osmat-login', syncedAt: new Date().toISOString() }, null, 2)}\n`,
      false,
    );
  } catch {
    /* non-fatal best-effort metadata sync */
  }
}

export function syncRunnerGatewayHint(osmatHomeDir: string, gatewayUrl: string, authFingerprint?: string): void {
  syncRunnerGatewayHintToDir(join(resolve(osmatHomeDir), 'runner'), gatewayUrl, authFingerprint);
}

export function readRunnerGatewayHintFromDir(runnerDir: string): { gatewayUrl?: string; authFingerprint?: string } | null {
  const raw = readJsonFileSafe<Record<string, unknown>>(join(resolve(runnerDir), 'gateway-sync.json'));
  if (!raw || typeof raw !== 'object') return null;
  return {
    gatewayUrl: typeof raw.gatewayUrl === 'string' ? raw.gatewayUrl.trim() : undefined,
    authFingerprint: typeof raw.authFingerprint === 'string' ? raw.authFingerprint.trim() : undefined,
  };
}

export function readRunnerGatewayHint(osmatHomeDir: string): { gatewayUrl?: string; authFingerprint?: string } | null {
  return readRunnerGatewayHintFromDir(join(resolve(osmatHomeDir), 'runner'));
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

export function extractFrontmatterSkillId(raw: string, fallbackId: string): string {
  const lf = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (lf.startsWith('---\n')) {
    const endIdx = lf.indexOf('\n---', 4);
    if (endIdx !== -1) {
      for (const line of frontmatterLines(lf.slice(4, endIdx))) {
        if (/^\s/.test(line)) continue;
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        if (line.slice(0, colon).trim().toLowerCase() === 'id') {
          const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
          if (val) return sanitizeSkillSlug(val);
        }
      }
    }
  }
  return sanitizeSkillSlug(fallbackId);
}

export function parseSkillMarkdownFile(
  raw: string,
  fallbackId: string,
  updatedAt: string,
  source: 'global' | 'project' = 'global',
): SkillDocument | null {
  const lf = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  let meta: Record<string, string> = {};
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
  if (existsSync(directNested) && isWithinSkillsRoot(rootReal, directNested)) return directNested;
  const directFlat = join(skillsDir, `${slug}.md`);
  if (existsSync(directFlat) && isWithinSkillsRoot(rootReal, directFlat)) return directFlat;

  const collected = collectDiskSkillCandidates(skillsDir);
  if (!collected) return null;
  let flatFallback: string | null = null;
  for (const cand of collected.candidates) {
    try {
      if (extractFrontmatterSkillId(readFileSync(cand.filePath, 'utf8'), cand.fallbackId) !== slug) continue;
      if (cand.isNested) return cand.filePath;
      if (!flatFallback) flatFallback = cand.filePath;
    } catch { /* ignore unreadable skill file */ }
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
    writeAtomicUtf8Sync(existingTarget ?? join(skillsDir, `${slug}.md`), fm, false);
  } catch { /* non-fatal disk mirror */ }
}

export function removeCustomSkillFromOsmatHome(skillsDir: string, skillId: string): void {
  if (!skillsDir || !existsSync(skillsDir)) return;
  const slug = sanitizeSkillSlug(skillId);
  try {
    if (existsSync(join(skillsDir, slug, SKILL_ORIGIN_FILE)) && existsSync(join(skillsDir, slug, 'SKILL.md'))) {
      rmSync(join(skillsDir, slug), { recursive: true, force: true });
      return;
    }
    const flatFile = join(skillsDir, `${slug}.md`);
    if (existsSync(flatFile)) rmSync(flatFile, { force: true });
    for (const ent of readdirSync(skillsDir, { withFileTypes: true })) {
      if (ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.md') && ent.name.toLowerCase() !== 'readme.md') {
        const full = join(skillsDir, ent.name);
        const byName = sanitizeSkillSlug(basename(ent.name, '.md')) === slug;
        if (byName || extractFrontmatterSkillId(readFileSync(full, 'utf8'), basename(ent.name, '.md')) === slug) {
          rmSync(full, { force: true });
        }
      } else if (ent.isDirectory()) {
        const nested = join(skillsDir, ent.name, 'SKILL.md');
        if (!existsSync(nested)) continue;
        const byName = sanitizeSkillSlug(ent.name) === slug;
        if (byName || extractFrontmatterSkillId(readFileSync(nested, 'utf8'), ent.name) === slug) {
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
