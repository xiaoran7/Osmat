/// <reference types="vite/client" />
import { version } from '../../package.json';

export const clientVersion = version;
export const CLIENT_RELEASE_TIMEOUT_MS = 12_000;

export type ClientReleaseErrorCode =
  | 'invalid_release_base'
  | 'unsupported_target'
  | 'network_offline'
  | 'request_timeout'
  | 'request_aborted'
  | 'release_unavailable'
  | 'invalid_manifest'
  | 'invalid_version'
  | 'invalid_installed_version'
  | 'invalid_asset';

export class ClientReleaseError extends Error {
  readonly code: ClientReleaseErrorCode;

  constructor(code: ClientReleaseErrorCode, message: string = code, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ClientReleaseError';
    this.code = code;
  }
}

function releaseBase(): string {
  const base = import.meta.env.VITE_OSMAT_RELEASE_BASE?.trim();
  if (!base) return '/releases/osmat/';
  let url: URL;
  try {
    url = new URL(base);
  } catch (cause) {
    throw new ClientReleaseError('invalid_release_base', 'invalid_release_base', { cause });
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new ClientReleaseError('invalid_release_base');
  }
  return url.href.replace(/\/+$/, '') + '/';
}

const filenames = {
  windowsDesktop: 'windows-x64.zip',
  androidArm64: 'android-arm64-release.apk',
  androidX86_64: 'android-x86_64-release.apk',
} as const;

export type ReleaseTarget = keyof typeof filenames;

export const RELEASE_TARGET_LABELS: Record<ReleaseTarget, string> = {
  windowsDesktop: 'Windows x64',
  androidArm64: 'Android arm64',
  androidX86_64: 'Android x86_64',
};

export interface ClientReleaseInfo {
  tag: string;
  target: ReleaseTarget;
  newer: boolean;
  url: string;
  size: number;
  sha256: string;
}

export interface CheckClientReleaseOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface ParsedSemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_CORE_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const NUMERIC_ID_RE = /^(?:0|[1-9]\d*)$/;
const ALL_DIGITS_RE = /^\d+$/;

function parseSemVer(raw: unknown, requireVPrefix: boolean, errorCode: 'invalid_version' | 'invalid_installed_version'): ParsedSemVer {
  if (typeof raw !== 'string') throw new ClientReleaseError(errorCode);
  const body = requireVPrefix ? (raw.startsWith('v') ? raw.slice(1) : '') : raw;
  const match = SEMVER_CORE_RE.exec(body);
  if (!match) throw new ClientReleaseError(errorCode);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    throw new ClientReleaseError(errorCode);
  }
  const prerelease = match[4] ? match[4].split('.') : [];
  for (const id of prerelease) {
    if (ALL_DIGITS_RE.test(id) && !NUMERIC_ID_RE.test(id)) {
      throw new ClientReleaseError(errorCode);
    }
  }
  return { major, minor, patch, prerelease };
}

function compareSemVer(a: ParsedSemVer, b: ParsedSemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const aId = aPre[i]!;
    const bId = bPre[i]!;
    if (aId === bId) continue;
    const aNum = ALL_DIGITS_RE.test(aId);
    const bNum = ALL_DIGITS_RE.test(bId);
    if (aNum && bNum) {
      const aVal = BigInt(aId);
      const bVal = BigInt(bId);
      return aVal < bVal ? -1 : 1;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return aId < bId ? -1 : 1;
  }
  return aPre.length - bPre.length;
}

export function clientTarget(): ReleaseTarget {
  const win = typeof window !== 'undefined'
    ? (window as Window & { OsmatAndroidBridge?: { releaseAbi?: () => string } })
    : undefined;
  const bridge = win?.OsmatAndroidBridge;
  if (typeof bridge?.releaseAbi === 'function') {
    const abi = String(bridge.releaseAbi() ?? '').trim().toLowerCase();
    if (abi === 'arm64' || abi === 'arm64-v8a') return 'androidArm64';
    if (abi === 'x86_64') return 'androidX86_64';
    throw new ClientReleaseError('unsupported_target');
  }

  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent ?? '') : '';
  if (/Android/i.test(ua)) {
    if (/\b(?:x86_64|x86-64|amd64)\b/i.test(ua)) return 'androidX86_64';
    if (/\b(?:arm64(?:-v8a)?|aarch64)\b/i.test(ua)) return 'androidArm64';
    throw new ClientReleaseError('unsupported_target');
  }
  if (/Windows/i.test(ua) && !/Windows Phone|IEMobile/i.test(ua)) {
    return 'windowsDesktop';
  }
  throw new ClientReleaseError('unsupported_target');
}

export function readRelease(value: unknown, target: ReleaseTarget, installed = clientVersion): ClientReleaseInfo {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ClientReleaseError('invalid_manifest');
  }
  const manifest = value as { version?: unknown; assets?: Record<string, { file?: unknown; size?: unknown; sha256?: unknown }> };
  const tag = manifest.version;
  const parsedTag = parseSemVer(tag, true, 'invalid_version');
  const parsedInstalled = parseSemVer(installed, false, 'invalid_installed_version');
  const asset = manifest.assets && typeof manifest.assets === 'object' ? manifest.assets[target] : undefined;
  const file = `Osmat-${tag as string}-${filenames[target]}`;
  if (!asset || typeof asset !== 'object' || asset.file !== file ||
      typeof asset.size !== 'number' || !Number.isSafeInteger(asset.size) || asset.size <= 0 ||
      typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(asset.sha256)) {
    throw new ClientReleaseError('invalid_asset');
  }
  const newer = compareSemVer(parsedTag, parsedInstalled) > 0;
  return { tag: tag as string, target, newer, url: releaseBase() + file, size: asset.size, sha256: asset.sha256 };
}

function classifyAbortOrNetworkError(
  err: unknown,
  callerSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
  fallback: 'release_unavailable' | 'invalid_manifest',
): ClientReleaseError {
  if (err instanceof ClientReleaseError) return err;
  if (callerSignal?.aborted) {
    return new ClientReleaseError('request_aborted', 'request_aborted', { cause: err });
  }
  if (timeoutSignal.aborted || (err instanceof Error && err.name === 'TimeoutError')) {
    return new ClientReleaseError('request_timeout', 'request_timeout', { cause: err });
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return new ClientReleaseError('request_aborted', 'request_aborted', { cause: err });
  }
  if (fallback === 'release_unavailable' && typeof navigator !== 'undefined' && navigator.onLine === false) {
    return new ClientReleaseError('network_offline', 'network_offline', { cause: err });
  }
  return new ClientReleaseError(fallback, fallback, { cause: err });
}

export async function checkClientRelease(options: CheckClientReleaseOptions = {}): Promise<ClientReleaseInfo> {
  const target = clientTarget();
  const base = releaseBase();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new ClientReleaseError('network_offline');
  }
  if (options.signal?.aborted) {
    throw new ClientReleaseError('request_aborted', 'request_aborted', { cause: options.signal.reason });
  }
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : CLIENT_RELEASE_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  let response: Response;
  try {
    response = await fetch(base + 'latest.json', {
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal,
    });
  } catch (err) {
    throw classifyAbortOrNetworkError(err, options.signal, timeoutSignal, 'release_unavailable');
  }

  if (!response.ok) {
    throw new ClientReleaseError('release_unavailable');
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (err) {
    throw classifyAbortOrNetworkError(err, options.signal, timeoutSignal, 'invalid_manifest');
  }

  return readRelease(payload, target);
}
