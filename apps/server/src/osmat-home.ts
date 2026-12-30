/**
 * Osmat Standard Agent Home Directory (`.Osmat/`) Layout & Config Sync (`osmat-home.ts`).
 * Mirrors standard local agent conventions (`~/.Osmat/config.json`, `memory/`, `skills/`):
 * - Keeps agent memory files (`memory/MEMORY.md`, `memory/USER.md`) strictly local for file-based inspection.
 * - Syncs non-secret configuration to `config.json` (never writes plaintext API keys, tokens, or cookies).
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  DEFAULT_AUTO_APPROVE_SETTINGS,
  normalizeAutoApproveSettings,
  type AutoApproveSettings,
  type ExecutionPlane,
  type HarnessMode,
} from '@osmat/protocol';
import {
  VALID_MODES,
  VALID_PLANES,
  type ProductSettings,
} from './product-store-helpers.js';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';
import { isPathInsideRoot } from './workspace-path-guard.js';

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

const AUTO_APPROVE_KEYS = Object.keys(DEFAULT_AUTO_APPROVE_SETTINGS) as Array<keyof AutoApproveSettings>;
const KNOWN_AUTO_APPROVE_KEYS = new Set<string>(AUTO_APPROVE_KEYS);

function formatConfigDiagnostic(d: OsmatConfigDiagnostic): string {
  return d.field ? `${d.field} (${d.code}): ${d.message}` : `${d.code}: ${d.message}`;
}

function replaceConfigDiagnostics(layout: OsmatHomeLayout, nextConfigDiagnostics: OsmatConfigDiagnostic[]): void {
  const retained = layout.configDiagnostics.filter((d) => d.code.startsWith('MEMORY_'));
  layout.configDiagnostics = [...retained, ...nextConfigDiagnostics];
}

export function readOsmatMemoryFileSafe(
  filePath: string,
  diagnostics?: OsmatConfigDiagnostic[],
  field?: string,
  rootDir?: string,
): string | null {
  const diagField = field ?? basename(filePath);
  const recordMemoryWarning = (code: string, message: string): null => {
    const diagnostic: OsmatConfigDiagnostic = { code, field: diagField, message };
    diagnostics?.push(diagnostic);
    console.warn(`[osmat-home] Memory read warning (${filePath}): ${formatConfigDiagnostic(diagnostic)}`);
    return null;
  };
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      return recordMemoryWarning('MEMORY_PATH_SYMLINK', 'memory path must not be a symbolic link');
    }
    if (!st.isFile()) {
      return recordMemoryWarning('MEMORY_PATH_NOT_FILE', 'memory path is not a regular file');
    }
    let targetToRead = filePath;
    if (rootDir) {
      const realRoot = realpathSync.native(rootDir);
      const realTarget = realpathSync.native(filePath);
      if (!isPathInsideRoot(realRoot, realTarget)) {
        return recordMemoryWarning('MEMORY_PATH_OUTSIDE_ROOT', 'memory path resolves outside Osmat home directory');
      }
      targetToRead = realTarget;
    }
    return readFileSync(targetToRead, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    const reason = code || (err instanceof Error ? err.message : String(err));
    return recordMemoryWarning('MEMORY_READ_ERROR', `failed to read memory file (${reason})`);
  }
}

export async function readOsmatMemoryFileSafeAsync(
  filePath: string,
  diagnostics?: OsmatConfigDiagnostic[],
  field?: string,
  rootDir?: string,
): Promise<string | null> {
  const diagField = field ?? basename(filePath);
  const recordMemoryWarning = (code: string, message: string): null => {
    const diagnostic: OsmatConfigDiagnostic = { code, field: diagField, message };
    diagnostics?.push(diagnostic);
    console.warn(`[osmat-home] Memory read warning (${filePath}): ${formatConfigDiagnostic(diagnostic)}`);
    return null;
  };
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink()) {
      return recordMemoryWarning('MEMORY_PATH_SYMLINK', 'memory path must not be a symbolic link');
    }
    if (!st.isFile()) {
      return recordMemoryWarning('MEMORY_PATH_NOT_FILE', 'memory path is not a regular file');
    }
    let targetToRead = filePath;
    if (rootDir) {
      const [realRoot, realTarget] = await Promise.all([realpath(rootDir), realpath(filePath)]);
      if (!isPathInsideRoot(realRoot, realTarget)) {
        return recordMemoryWarning('MEMORY_PATH_OUTSIDE_ROOT', 'memory path resolves outside Osmat home directory');
      }
      targetToRead = realTarget;
    }
    return await readFile(targetToRead, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    const reason = code || (err instanceof Error ? err.message : String(err));
    return recordMemoryWarning('MEMORY_READ_ERROR', `failed to read memory file (${reason})`);
  }
}

export function validateConfigBaseUrl(
  field: string,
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
  replaceConfigDiagnostics(layout, []);
  if (!existsSync(layout.configFile)) return null;
  const recordFatal = (diagnostic: OsmatConfigDiagnostic): null => {
    replaceConfigDiagnostics(layout, [diagnostic]);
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
      const rawAutoApprove = raw.autoApprove as Record<string, unknown>;
      for (const key of Object.keys(rawAutoApprove)) {
        if (!KNOWN_AUTO_APPROVE_KEYS.has(key)) {
          diagnostics.push({
            code: 'UNKNOWN_CONFIG_KEY',
            field: `autoApprove.${key}`,
            message: 'unknown autoApprove key is ignored',
          });
        }
      }
      const validated: AutoApproveSettings = { ...DEFAULT_AUTO_APPROVE_SETTINGS };
      for (const key of AUTO_APPROVE_KEYS) {
        const val = rawAutoApprove[key];
        if (val === undefined) continue;
        if (typeof val === 'boolean') {
          validated[key] = val;
        } else {
          validated[key] = false;
          diagnostics.push({
            code: 'INVALID_BOOLEAN',
            field: `autoApprove.${key}`,
            message: 'must be a boolean',
          });
        }
      }
      out.autoApprove = validated;
    } else {
      diagnostics.push({ code: 'INVALID_OBJECT', field: 'autoApprove', message: 'must be an object of boolean flags' });
    }
  }

  replaceConfigDiagnostics(layout, diagnostics);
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
  replaceConfigDiagnostics(layout, []);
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
    const seed = readOsmatMemoryFileSafe(legacyMemory, layout.configDiagnostics, 'MEMORY.md', layout.rootDir) ?? '';
    writeAtomicUtf8Sync(layout.memoryFile, seed, true);
  }
  if (!existsSync(layout.userMemoryFile)) {
    const seed = readOsmatMemoryFileSafe(legacyUser, layout.configDiagnostics, 'USER.md', layout.rootDir) ?? '';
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

export {
  SKILL_ORIGIN_FILE,
  computeDiskSkillsSignature,
  computeDiskSkillsSignatureAsync,
  extractFrontmatterSkillId,
  formatSkillMarkdown,
  loadDiskSkillsFromOsmatHome,
  loadDiskSkillsFromOsmatHomeAsync,
  parseSkillMarkdownFile,
  removeCustomSkillFromOsmatHome,
  sanitizeSkillSlug,
  syncCustomSkillsWithOsmatHome,
  writeCustomSkillToOsmatHome,
  type ComputeDiskSkillsSignatureOptions,
  type DiskSkillScanEntry,
  type DiskSkillScanSnapshot,
  type LoadDiskSkillsAsyncOptions,
} from './osmat-home-skills.js';
