/**
 * Osmat v0.6.0 (Milestone M3) Pure-Node Android APK ZIP Byte Inspector & Read-Only ADB Coexistence Probe.
 * - Zero external dependencies (`node:fs`, `node:crypto`, `node:child_process`, `node:path`, `node:url`)
 * - Scans ZIP EOCD (`0x06054b50`) + Central Directory (`0x02014b50`) safely across APK Signature v2/v3 blocks
 * - Strictly read-only `adb` coexistence check (`windowsHide: true`, `timeout: 2500`, zero installs)
 * Author: Tanner
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AndroidEdgeBuildReport, ApkZipBreakdown, ConnectedAdbDeviceInfo } from '@osmat/protocol';

const EOCD_SIGNATURE = 0x06054b50;
const CD_HEADER_SIGNATURE = 0x02014b50;
const MIN_EOCD_BYTES = 22;
const MAX_ZIP_COMMENT_BYTES = 0xffff;
const CD_FIXED_HEADER_BYTES = 46;
const BUDGET_LIMIT_MB = 6 as const;
const BUDGET_LIMIT_BYTES = BUDGET_LIMIT_MB * 1024 * 1024;
const LEGACY_HERMES_APK_MB = 38.03 as const;
const ADB_TIMEOUT_MS = 2_500;
const ADB_MAX_BUFFER_BYTES = 512 * 1024;
const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const DEFAULT_DELIVERABLES_DIR = process.env.OSMAT_DELIVERABLES_DIR?.trim() || resolve(DEFAULT_REPO_ROOT, '../../Deliverables/osmat');

function readAndroidGradleVersion(): { versionCode: number; versionName: string } {
  const gradleFile = join(DEFAULT_REPO_ROOT, 'apps/android-edge/app/build.gradle.kts');
  if (existsSync(gradleFile)) {
    try {
      const raw = readFileSync(gradleFile, 'utf8');
      const codeMatch = /versionCode\s*=\s*(\d+)/.exec(raw);
      const nameMatch = /versionName\s*=\s*"([^"]+)"/.exec(raw);
      if (codeMatch?.[1] && nameMatch?.[1]) {
        return { versionCode: Number(codeMatch[1]), versionName: nameMatch[1] };
      }
    } catch { /* ignore */ }
  }
  return { versionCode: 0, versionName: '0.0.0' };
}

export const PURIFIED_ANDROID_EDGE_MODULES: readonly string[] = [
  'OsmatKeepAliveService', 'GatewayStreamHub', 'SecureConfigStore', 'BiometricGuard',
  'ShizukuManager', 'AdbScreenSession', 'ShizukuVirtualDisplay', 'NowPlayingReader',
  'HeraldAssistService', 'TwinNotificationListener', 'TermuxCompanion',
];

export interface AdbExecInvocation {
  command: string;
  args: string[];
  windowsHide: true;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface AdbExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut?: boolean;
  aborted?: boolean;
}

export type AdbCommandRunner = (
  invocation: AdbExecInvocation,
) => Promise<AdbExecResult>;

export interface AndroidApkInspectorOptions {
  apkSearchDir?: string;
  repoRoot?: string;
  deliverablesDir?: string;
  skipAdbProbe?: boolean;
  adbBinPath?: string;
  adbRunner?: AdbCommandRunner;
}

function formatSizeMb(sizeBytes: number): number {
  if (sizeBytes <= 0) return 0;
  const rawMb = sizeBytes / (1024 * 1024);
  return rawMb >= 0.01 ? Number(rawMb.toFixed(2)) : Number(rawMb.toFixed(4));
}

function findEocdOffset(buf: Buffer, fileName: string): number {
  if (buf.length < MIN_EOCD_BYTES) {
    throw new Error(`Invalid APK/ZIP (${fileName}): smaller than 22-byte EOCD.`);
  }
  const minPos = Math.max(0, buf.length - MIN_EOCD_BYTES - MAX_ZIP_COMMENT_BYTES);
  for (let pos = buf.length - MIN_EOCD_BYTES; pos >= minPos; pos -= 1) {
    if (buf.readUInt32LE(pos) !== EOCD_SIGNATURE) continue;
    const commentLen = buf.readUInt16LE(pos + 20);
    const cdSize = buf.readUInt32LE(pos + 12);
    const cdOffset = buf.readUInt32LE(pos + 16);
    if (pos + MIN_EOCD_BYTES + commentLen <= buf.length && cdOffset + cdSize <= pos) {
      return pos;
    }
  }
  throw new Error(`Invalid APK/ZIP (${fileName}): End-of-Central-Directory (0x06054b50) not found.`);
}

export function inspectApkZipBuffer(
  buf: Buffer,
  fileName: string,
  variant: 'arm64-v8a' | 'x86_64',
): ApkZipBreakdown {
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const eocdOffset = findEocdOffset(buf, fileName);
  const expectedEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const cdEnd = cdOffset + cdSize;

  let cursor = cdOffset;
  let parsedEntries = 0;
  let dexCount = 0;
  let dexCompressedBytes = 0;
  let webAssetCount = 0;
  const nativeSoEntries: string[] = [];
  let hasChaquopyPayload = false;
  let hasEmbeddedTermuxBootstrap = false;

  while (cursor < cdEnd && (expectedEntries === 0xffff || parsedEntries < expectedEntries)) {
    if (cursor + CD_FIXED_HEADER_BYTES > cdEnd || cursor + CD_FIXED_HEADER_BYTES > buf.length) {
      throw new Error(`Truncated ZIP Central Directory header at offset ${cursor} in ${fileName}.`);
    }
    const sig = buf.readUInt32LE(cursor);
    if (sig !== CD_HEADER_SIGNATURE) {
      throw new Error(`Invalid ZIP Central Directory signature 0x${sig.toString(16)} in ${fileName}.`);
    }
    const compressedBytes = buf.readUInt32LE(cursor + 20);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const recordBytes = CD_FIXED_HEADER_BYTES + nameLen + extraLen + commentLen;
    if (cursor + recordBytes > cdEnd || cursor + recordBytes > buf.length) {
      throw new Error(`Truncated ZIP Central Directory entry at offset ${cursor} in ${fileName}.`);
    }

    const entryName = buf
      .subarray(cursor + CD_FIXED_HEADER_BYTES, cursor + CD_FIXED_HEADER_BYTES + nameLen)
      .toString('utf8')
      .replaceAll('\\', '/');
    const lowerName = entryName.toLowerCase();

    if (/^classes[^/]*\.dex$/i.test(entryName)) {
      dexCount += 1;
      dexCompressedBytes += compressedBytes;
    }
    if (entryName.startsWith('assets/web/') && !entryName.endsWith('/')) {
      webAssetCount += 1;
    }
    if (/^assets\/termux\/bootstrap-[^/]+\.zip$/i.test(entryName)) {
      hasEmbeddedTermuxBootstrap = true;
    }
    if (entryName.startsWith('lib/') && entryName.endsWith('.so') && !entryName.endsWith('/')) {
      nativeSoEntries.push(entryName);
    }
    if (lowerName.includes('chaquopy') || lowerName.includes('libpython') || lowerName.endsWith('.pyc')) {
      hasChaquopyPayload = true;
    }

    cursor += recordBytes;
    parsedEntries += 1;
  }

  return {
    variant, fileName, sizeBytes: buf.length, sizeMb: formatSizeMb(buf.length),
    sha256, dexCount, dexCompressedBytes, webAssetCount, nativeSoEntries,
    hasChaquopyPayload, hasEmbeddedTermuxBootstrap,
  };
}

const APK_INSPECT_CACHE = new Map<string, { size: number; mtimeMs: number; breakdown: ApkZipBreakdown }>();
let CACHED_ADB_BIN: string | null = null;
const FAST_ADB_CACHE_TTL_MS = 2_500;
const fastAdbDevicesCache = new Map<string, { at: number; devices: ConnectedAdbDeviceInfo[] }>();

export function inspectApkZipFile(apkPath: string, variant: 'arm64-v8a' | 'x86_64'): ApkZipBreakdown {
  const resolved = resolve(apkPath);
  const st = statSync(resolved);
  const cacheKey = `${resolved}::${variant}`;
  const cached = APK_INSPECT_CACHE.get(cacheKey);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return cached.breakdown;
  }
  const breakdown = inspectApkZipBuffer(readFileSync(resolved), basename(resolved), variant);
  if (APK_INSPECT_CACHE.size >= 32) {
    const oldest = APK_INSPECT_CACHE.keys().next().value;
    if (oldest !== undefined) APK_INSPECT_CACHE.delete(oldest);
  }
  APK_INSPECT_CACHE.set(cacheKey, { size: st.size, mtimeMs: st.mtimeMs, breakdown });
  return breakdown;
}

function listMatchingApksInDir(dirPath: string, nameSubstring?: string): string[] {
  if (!existsSync(dirPath)) return [];
  try {
    const candidates: Array<{ fullPath: string; unsigned: boolean; mtimeMs: number }> = [];
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (!lower.endsWith('.apk')) continue;
      if (nameSubstring && !lower.includes(nameSubstring.toLowerCase())) continue;
      const fullPath = join(dirPath, entry.name);
      candidates.push({ fullPath, unsigned: lower.endsWith('-unsigned.apk'), mtimeMs: statSync(fullPath).mtimeMs });
    }
    candidates.sort((a, b) => {
      if (a.unsigned !== b.unsigned) return a.unsigned ? 1 : -1;
      return b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : a.fullPath.localeCompare(b.fullPath);
    });
    return candidates.map((c) => c.fullPath);
  } catch {
    return [];
  }
}

function resolveVariantApkCandidates(variant: 'arm64-v8a' | 'x86_64', options: AndroidApkInspectorOptions): string[] {
  const flavorDir = variant === 'arm64-v8a' ? 'arm64' : 'x86_64';
  const token = variant === 'arm64-v8a' ? 'arm64' : 'x86_64';

  if (options.apkSearchDir?.trim()) {
    const customRoot = resolve(options.apkSearchDir.trim());
    return [
      ...listMatchingApksInDir(join(customRoot, `apps/android-edge/app/build/outputs/apk/${flavorDir}/release`)),
      ...listMatchingApksInDir(join(customRoot, `${flavorDir}/release`)),
      ...listMatchingApksInDir(customRoot, token),
    ];
  }

  const repoRoot = options.repoRoot?.trim() ? resolve(options.repoRoot.trim()) : DEFAULT_REPO_ROOT;
  const deliverables = options.deliverablesDir?.trim() ? resolve(options.deliverablesDir.trim()) : DEFAULT_DELIVERABLES_DIR;
  return [
    ...listMatchingApksInDir(join(repoRoot, `apps/android-edge/app/build/outputs/apk/${flavorDir}/release`)),
    ...listMatchingApksInDir(join(repoRoot, 'apps/android-edge/app/build/outputs/apk/release'), token),
    ...listMatchingApksInDir(deliverables, token),
  ];
}

function inspectFirstValidVariant(variant: 'arm64-v8a' | 'x86_64', options: AndroidApkInspectorOptions): ApkZipBreakdown | undefined {
  for (const candidate of resolveVariantApkCandidates(variant, options)) {
    try { return inspectApkZipFile(candidate, variant); } catch { /* skip unreadable candidate */ }
  }
  return undefined;
}

function resolveAdbBinary(explicitBin?: string): string {
  if (explicitBin?.trim()) return explicitBin.trim();
  if (CACHED_ADB_BIN !== null) return CACHED_ADB_BIN;
  const envAdb = process.env.ADB_PATH?.trim();
  if (envAdb && existsSync(envAdb)) { CACHED_ADB_BIN = envAdb; return envAdb; }
  const sdkRoot =
    process.env.ANDROID_HOME?.trim() ||
    process.env.ANDROID_SDK_ROOT?.trim() ||
    (process.platform === 'win32' && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : '');
  if (sdkRoot) {
    const sdkAdb = join(sdkRoot, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
    if (existsSync(sdkAdb)) { CACHED_ADB_BIN = sdkAdb; return sdkAdb; }
  }
  CACHED_ADB_BIN = 'adb';
  return 'adb';
}

export async function execAdbFile(
  invocation: AdbExecInvocation,
  maxBuffer: number,
  runner?: AdbCommandRunner,
): Promise<AdbExecResult> {
  if (invocation.signal?.aborted) {
    return { stdout: '', stderr: 'Command aborted', exitCode: 130, aborted: true, timedOut: false };
  }
  if (runner) {
    try {
      return await runner(invocation);
    } catch (err) {
      const errObj = err as { code?: unknown; name?: unknown };
      if (invocation.signal?.aborted || errObj?.code === 'ABORT_ERR' || errObj?.name === 'AbortError') {
        return { stdout: '', stderr: 'Command aborted', exitCode: 130, aborted: true, timedOut: false };
      }
      throw err;
    }
  }
  return new Promise((resolveRun) => {
    execFile(
      invocation.command,
      invocation.args,
      {
        windowsHide: true,
        timeout: invocation.timeoutMs,
        maxBuffer,
        ...(invocation.signal ? { signal: invocation.signal } : {}),
      },
      (err, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (!err) {
          resolveRun({ stdout: outStr, stderr: errStr, exitCode: 0, timedOut: false, aborted: false });
          return;
        }
        const errObj = err as NodeJS.ErrnoException & { killed?: boolean };
        if (invocation.signal?.aborted || errObj.code === 'ABORT_ERR' || errObj.name === 'AbortError') {
          resolveRun({
            stdout: outStr,
            stderr: [errStr.trimEnd(), 'Command aborted'].filter(Boolean).join('\n'),
            exitCode: 130,
            aborted: true,
            timedOut: false,
          });
          return;
        }
        if (errObj.killed && errObj.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          resolveRun({
            stdout: outStr,
            stderr: [errStr.trimEnd(), `Command timed out after ${invocation.timeoutMs}ms`].filter(Boolean).join('\n'),
            exitCode: 124,
            timedOut: true,
            aborted: false,
          });
          return;
        }
        const code = typeof errObj.code === 'number' ? Number(errObj.code) : 1;
        resolveRun({
          stdout: outStr,
          stderr: errStr || err.message,
          exitCode: code,
          timedOut: false,
          aborted: false,
        });
      },
    );
  });
}

function execReadOnlyAdb(
  command: string,
  args: string[],
  runner?: AdbCommandRunner,
  signal?: AbortSignal,
): Promise<AdbExecResult> {
  const invocation: AdbExecInvocation = {
    command,
    args,
    windowsHide: true,
    timeoutMs: ADB_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  };
  return execAdbFile(invocation, ADB_MAX_BUFFER_BYTES, runner);
}

function parseAdbDevicesOutput(stdout: string): ConnectedAdbDeviceInfo[] {
  const parsed: ConnectedAdbDeviceInfo[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('*') || line.toLowerCase().startsWith('list of devices')) continue;
    const match = /^([^\s]+)\s+([^\s]+)/.exec(line);
    if (match) parsed.push({ serial: match[1]!, state: match[2]! });
  }
  return parsed;
}

/**
 * Fast `adb devices`-only probe skipping per-device `getprop`/`pm list packages` (300-800ms each).
 * Cached for 2.5s when using host adb (bypassed whenever a custom `adbRunner` is injected).
 */
export async function listConnectedAdbDevicesFast(
  options: Pick<AndroidApkInspectorOptions, 'skipAdbProbe' | 'adbBinPath' | 'adbRunner'> & { signal?: AbortSignal } = {},
): Promise<ConnectedAdbDeviceInfo[]> {
  if (options.signal?.aborted) return [];
  if (options.skipAdbProbe && !options.adbRunner) return [];
  const adbCmd = resolveAdbBinary(options.adbBinPath);
  if (!options.adbRunner) {
    const cached = fastAdbDevicesCache.get(adbCmd);
    if (cached && Date.now() - cached.at < FAST_ADB_CACHE_TTL_MS) {
      return cached.devices.map((d) => ({ ...d }));
    }
  }
  const listed = await execReadOnlyAdb(adbCmd, ['devices'], options.adbRunner, options.signal);
  if (listed.aborted || options.signal?.aborted) return [];
  const parsed = listed.exitCode === 0 && listed.stdout.trim() ? parseAdbDevicesOutput(listed.stdout) : [];
  if (!options.adbRunner && !listed.timedOut) {
    fastAdbDevicesCache.set(adbCmd, { at: Date.now(), devices: parsed });
  }
  return parsed.map((d) => ({ ...d }));
}

export function redactAdbSerial(rawSerial: string): string {
  const digest = createHash('sha256').update(rawSerial).digest('hex').slice(0, 8);
  return `usb-${digest}`;
}

export async function probeConnectedAdbDevices(
  options: Pick<AndroidApkInspectorOptions, 'skipAdbProbe' | 'adbBinPath' | 'adbRunner'> = {},
): Promise<ConnectedAdbDeviceInfo[]> {
  if (options.skipAdbProbe) return [];
  const adbCmd = resolveAdbBinary(options.adbBinPath);
  const listed = await execReadOnlyAdb(adbCmd, ['devices'], options.adbRunner);
  if (listed.exitCode !== 0 || !listed.stdout.trim()) return [];

  const parsed = parseAdbDevicesOutput(listed.stdout);

  await Promise.all(parsed.map(async (dev) => {
    if (dev.state !== 'device') return;
    const rawSerial = dev.serial;
    const [modelRes, relRes, pkgRes] = await Promise.all([
      execReadOnlyAdb(adbCmd, ['-s', rawSerial, 'shell', 'getprop', 'ro.product.model'], options.adbRunner),
      execReadOnlyAdb(adbCmd, ['-s', rawSerial, 'shell', 'getprop', 'ro.build.version.release'], options.adbRunner),
      execReadOnlyAdb(adbCmd, ['-s', rawSerial, 'shell', 'pm', 'list', 'packages', 'dev.tanner'], options.adbRunner),
    ]);
    const model = modelRes.exitCode === 0 ? modelRes.stdout.trim() : '';
    const androidRelease = relRes.exitCode === 0 ? relRes.stdout.trim() : '';
    if (model) dev.model = model;
    if (androidRelease) dev.androidRelease = androidRelease;
    if (pkgRes.exitCode === 0) {
      const pkgs = new Set(pkgRes.stdout.split(/\r?\n/).map((l) => l.trim().replace(/^package:/, '')).filter(Boolean));
      dev.hermesMobileInstalled = pkgs.has('dev.tanner.hermesmobile');
      dev.osmatInstalled = pkgs.has('dev.tanner.osmat');
    }
  }));

  return parsed.map((dev) => ({ ...dev, serial: redactAdbSerial(dev.serial) }));
}

export async function inspectAndroidEdgeBuild(options: AndroidApkInspectorOptions = {}): Promise<AndroidEdgeBuildReport> {
  const arm64Apk = inspectFirstValidVariant('arm64-v8a', options);
  const x86_64Apk = inspectFirstValidVariant('x86_64', options);
  const builtApks = [arm64Apk, x86_64Apk].filter((x): x is ApkZipBreakdown => x !== undefined);
  const built = builtApks.length > 0;
  const under6MbBudget = built && builtApks.every((apk) => apk.sizeBytes <= BUDGET_LIMIT_BYTES);
  const zeroChaquopyVerified = built && builtApks.every((apk) => !apk.hasChaquopyPayload);
  const embeddedTermuxBundled = built && builtApks.some((apk) => apk.hasEmbeddedTermuxBootstrap);
  const connectedDevices = await probeConnectedAdbDevices(options);
  const { versionCode, versionName } = readAndroidGradleVersion();

  return {
    ok: true,
    applicationId: 'dev.tanner.osmat',
    coexistsWithPackage: 'dev.tanner.hermesmobile',
    versionCode,
    versionName,
    built,
    budgetLimitMb: null,
    legacyHermesApkMb: LEGACY_HERMES_APK_MB,
    ...(arm64Apk ? { arm64Apk } : {}),
    ...(x86_64Apk ? { x86_64Apk } : {}),
    under6MbBudget,
    zeroChaquopyVerified,
    embeddedTermuxBundled,
    purifiedModules: [...PURIFIED_ANDROID_EDGE_MODULES],
    connectedDevices,
    sampledAt: new Date().toISOString(),
  };
}
