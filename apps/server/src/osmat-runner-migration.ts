/**
 * Osmat Runner Config Migration & Gateway Hint Sync (`osmat-runner-migration.ts`).
 * Handles legacy `~/.agenthub/` -> `~/.Osmat/runner/` config migration guarded by `device_id`,
 * local shared Codex endpoint probing, and non-secret gateway hint alignment.
 * Author: Tanner
 */
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readJsonFileSafe, writeAtomicUtf8Sync } from './product-store-io.js';
import {
  extractBoundGatewayFromBinding,
  isValidRunnerIdentityFile,
  normalizeRunnerBindGatewayUrl,
  readPlainJsonFile,
  type DesktopRunnerPublicMeta,
} from './runner-status-probe.js';

const LEGACY_MIGRATION_MARKER = 'legacy-migration.json';
const TRACKED_RUNNER_FILES = ['identity.json', 'device.json', 'binding.json'] as const;

export interface LegacyRunnerMigrationResult {
  ok: true;
  targetDir: string;
  migratedFiles: string[];
  skippedFiles: string[];
}

export function isLegacyBindingMigrated(runnerDir: string): boolean {
  const marker = readJsonFileSafe<Record<string, unknown>>(join(resolve(runnerDir), LEGACY_MIGRATION_MARKER));
  return marker?.bindingMigrated === true;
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
  return new Promise(resolveEndpoint => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = (endpoint: string | null) => {
      socket.destroy();
      resolveEndpoint(endpoint);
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
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const data = parsed as Record<string, unknown>;
    if (requireDeviceId && !isValidRunnerIdentityFile(filePath)) {
      return null;
    }
    return { raw, data };
  } catch {
    return null;
  }
}

export function extractRunnerDeviceId(data: Record<string, unknown> | null | undefined): string | null {
  if (!data) return null;
  for (const key of ['device_id', 'deviceId']) {
    const val = data[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

export function isLegacyRunnerFileCompatible(
  osmatDir: string,
  legacyDir: string,
  legacyData: Record<string, unknown>,
): boolean {
  const osmatId = extractRunnerDeviceId(readValidRunnerJson(join(osmatDir, 'identity.json'), true)?.data);
  if (!osmatId) return false;
  const fileId = extractRunnerDeviceId(legacyData);
  if (fileId && fileId !== osmatId) return false;
  const legacyId = extractRunnerDeviceId(readValidRunnerJson(join(legacyDir, 'identity.json'), true)?.data);
  if (legacyId && legacyId !== osmatId) return false;
  return fileId === osmatId || legacyId === osmatId;
}

export function isLegacyRuntimeStateCompatible(osmatDir: string, legacyDir: string): boolean {
  const osmatId = extractRunnerDeviceId(readValidRunnerJson(join(osmatDir, 'identity.json'), true)?.data);
  if (!osmatId) return false;
  const legacyId = extractRunnerDeviceId(readValidRunnerJson(join(legacyDir, 'identity.json'), true)?.data);
  return legacyId === osmatId;
}

function isReadableLegacyMetadata(
  osmatDir: string,
  legacyDir: string,
  legacyData: Record<string, unknown>,
): boolean {
  if (isLegacyRunnerFileCompatible(osmatDir, legacyDir, legacyData)) return true;
  if (readValidRunnerJson(join(osmatDir, 'identity.json'), true)) return false;
  const legacyId = extractRunnerDeviceId(readValidRunnerJson(join(legacyDir, 'identity.json'), true)?.data);
  if (!legacyId) return false;
  const fileId = extractRunnerDeviceId(legacyData);
  return !fileId || fileId === legacyId;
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
  const bindingAlreadyMigrated = isLegacyBindingMigrated(targetDir);
  let bindingConfirmedOrCopied = false;
  for (const name of TRACKED_RUNNER_FILES) {
    const src = join(legacyDir, name);
    const dst = join(targetDir, name);
    if (!existsSync(src)) continue;
    if (src === dst) {
      skippedFiles.push(name);
      continue;
    }
    const isIdentity = name === 'identity.json';
    const isBinding = name === 'binding.json';
    const validSrc = readValidRunnerJson(src, isIdentity);
    if (!validSrc) {
      skippedFiles.push(name);
      continue;
    }
    const validDst = readValidRunnerJson(dst, isIdentity);
    if (isBinding && validDst) {
      bindingConfirmedOrCopied = true;
    }
    if (isBinding && !validDst && bindingAlreadyMigrated) {
      skippedFiles.push(name);
      continue;
    }
    if (isIdentity && validDst) {
      skippedFiles.push(name);
      continue;
    }
    if (!isIdentity && !isLegacyRunnerFileCompatible(targetDir, legacyDir, validSrc.data)) {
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
      if (isBinding) bindingConfirmedOrCopied = true;
      migratedFiles.push(name);
    } catch {
      skippedFiles.push(name);
    }
  }
  if (targetDir !== legacyDir && bindingConfirmedOrCopied && !bindingAlreadyMigrated) {
    try {
      writeAtomicUtf8Sync(
        join(targetDir, LEGACY_MIGRATION_MARKER),
        `${JSON.stringify({ version: 1, bindingMigrated: true, updatedAt: new Date().toISOString() }, null, 2)}\n`,
        false,
      );
    } catch {
      /* non-fatal best-effort marker persistence */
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

function readFreshestRunnerJson(
  osmatRunnerDir: string,
  legacyAgentHubDir: string,
  file: string,
): Record<string, unknown> | null {
  const osmatPath = join(osmatRunnerDir, file);
  const legacyPath = join(legacyAgentHubDir, file);
  if (file === 'identity.json') {
    return readValidRunnerJson(osmatPath, true)?.data ?? readValidRunnerJson(legacyPath, true)?.data ?? null;
  }
  const osmatData = readPlainJsonFile(osmatPath);
  if (file === 'binding.json' && !osmatData && isLegacyBindingMigrated(osmatRunnerDir)) {
    return null;
  }
  const rawLegacy = readPlainJsonFile(legacyPath);
  const legacyData =
    rawLegacy && isReadableLegacyMetadata(osmatRunnerDir, legacyAgentHubDir, rawLegacy) ? rawLegacy : null;
  if (osmatData && legacyData && isFileStrictlyNewer(legacyPath, osmatPath)) return legacyData;
  return osmatData ?? legacyData;
}

export function readCandidateRunnerTexts(
  osmatRunnerDir: string,
  legacyAgentHubDir: string,
  file: string,
): string[] {
  const osmatPath = join(osmatRunnerDir, file);
  const legacyPath = join(legacyAgentHubDir, file);
  const order =
    existsSync(osmatPath) && existsSync(legacyPath) && isFileStrictlyNewer(legacyPath, osmatPath)
      ? [legacyPath, osmatPath]
      : [osmatPath, legacyPath];
  const out: string[] = [];
  for (const p of order) {
    if (!existsSync(p)) continue;
    try {
      const text = readFileSync(p, 'utf8').trim();
      if (text && !out.includes(text)) out.push(text);
    } catch {
      /* ignore unreadable token file */
    }
  }
  return out;
}

/** Reads strictly non-secret public fields comparing `~/.Osmat/runner/` and `~/.agenthub/` by mtime. */
export function readRunnerPublicMetadata(
  osmatRunnerDir: string,
  legacyAgentHubDir: string,
): DesktopRunnerPublicMeta {
  const osmatHasAny = TRACKED_RUNNER_FILES.some((f) => existsSync(join(osmatRunnerDir, f)));
  const legacyHasAny = TRACKED_RUNNER_FILES.some((f) => existsSync(join(legacyAgentHubDir, f)));
  const bindingMigrated = isLegacyBindingMigrated(osmatRunnerDir);
  const legacyMigrationAvailable = TRACKED_RUNNER_FILES.some((f) => {
    const legacyPath = join(legacyAgentHubDir, f);
    const osmatPath = join(osmatRunnerDir, f);
    const isIdentity = f === 'identity.json';
    const legacyValid = readValidRunnerJson(legacyPath, isIdentity);
    if (!legacyValid) return false;
    const osmatValid = Boolean(readValidRunnerJson(osmatPath, isIdentity));
    if (isIdentity) return !osmatValid;
    if (f === 'binding.json' && !osmatValid && bindingMigrated) return false;
    if (!isLegacyRunnerFileCompatible(osmatRunnerDir, legacyAgentHubDir, legacyValid.data)) return false;
    return !osmatValid || isFileStrictlyNewer(legacyPath, osmatPath);
  });
  const configSource: DesktopRunnerPublicMeta['configSource'] = osmatHasAny
    ? 'osmat-home'
    : legacyHasAny
      ? 'agenthub-legacy'
      : 'none';
  const activeDir = configSource === 'agenthub-legacy' ? legacyAgentHubDir : osmatRunnerDir;

  const identity = readFreshestRunnerJson(osmatRunnerDir, legacyAgentHubDir, 'identity.json');
  const device = readFreshestRunnerJson(osmatRunnerDir, legacyAgentHubDir, 'device.json');
  const binding = readFreshestRunnerJson(osmatRunnerDir, legacyAgentHubDir, 'binding.json');

  const deviceId =
    typeof identity?.device_id === 'string' && identity.device_id.trim()
      ? identity.device_id.trim()
      : null;
  const deviceName =
    typeof device?.device_name === 'string' && device.device_name.trim()
      ? device.device_name.trim()
      : typeof device?.name === 'string' && device.name.trim()
        ? device.name.trim()
        : null;
  const boundGateway = extractBoundGatewayFromBinding(binding);
  const unifiedHomeActive = Boolean(readValidRunnerJson(join(osmatRunnerDir, 'identity.json'), true));
  return {
    deviceId,
    deviceName,
    boundGateway,
    configDir: activeDir,
    configSource,
    unifiedHomeActive,
    legacyMigrationAvailable,
  };
}

/** Checks strictly persisted binding.json + identity.json (by mtime; optional authFingerprint via gateway-sync.json). */
export function hasConfirmedRunnerBindingFor(
  osmatRunnerDir: string,
  legacyAgentHubDir: string,
  gatewayUrl: string,
  expectedAuthFingerprint?: string,
) {
  const target = normalizeRunnerBindGatewayUrl(gatewayUrl);
  if (!target) return { bound: false, deviceId: null, boundGateway: null, routes: [] };
  const identity = readFreshestRunnerJson(osmatRunnerDir, legacyAgentHubDir, 'identity.json');
  const binding = readFreshestRunnerJson(osmatRunnerDir, legacyAgentHubDir, 'binding.json');
  const deviceId = typeof identity?.device_id === 'string' && identity.device_id.trim() ? identity.device_id.trim() : null;
  const boundGateway = extractBoundGatewayFromBinding(binding);
  const expectedFp = expectedAuthFingerprint?.trim() ?? '';
  const fpMatched = !expectedFp || (readRunnerGatewayHintFromDir(osmatRunnerDir)?.authFingerprint ?? '') === expectedFp;
  const matched = Boolean(
    fpMatched &&
      binding?.registered === true &&
      deviceId &&
      boundGateway &&
      normalizeRunnerBindGatewayUrl(boundGateway) === target &&
      (!binding?.device_id || binding.device_id === deviceId),
  );
  const routes = matched && binding?.device_id === deviceId ? [
    ...(Array.isArray(binding?.preferred_gateways) ? binding.preferred_gateways : []),
    ...(Array.isArray(binding?.fallback_gateways) ? binding.fallback_gateways : []),
  ].filter((value): value is string => typeof value === 'string') : [];
  return { bound: matched, deviceId, boundGateway, routes };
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
