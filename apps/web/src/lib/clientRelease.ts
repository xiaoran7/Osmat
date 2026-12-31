/// <reference types="vite/client" />
import { version } from '../../package.json';

export const clientVersion = version;
export const CLIENT_RELEASE_TIMEOUT_MS = 12_000;

export type ClientReleaseErrorCode =
  | 'unsupported_target'
  | 'network_offline'
  | 'request_timeout'
  | 'release_unavailable';

export class ClientReleaseError extends Error {
  readonly code: ClientReleaseErrorCode;

  constructor(code: ClientReleaseErrorCode, message: string = code, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ClientReleaseError';
    this.code = code;
  }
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

const VERSION_RE = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parseVersion(raw: unknown, requireV: boolean): { core: [number, number, number]; pre: string[] } {
  if (typeof raw !== 'string') throw new ClientReleaseError('release_unavailable', 'invalid_version');
  if (requireV && !raw.startsWith('v')) throw new ClientReleaseError('release_unavailable', 'invalid_version');
  const m = VERSION_RE.exec(requireV ? raw.slice(1) : raw);
  if (!m) throw new ClientReleaseError('release_unavailable', 'invalid_version');
  const pre = m[4]?.split('.') ?? [];
  if (pre.some(id => /^0\d+$/.test(id))) throw new ClientReleaseError('release_unavailable', 'invalid_version');
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre };
}

function compareVersions(a: { core: [number, number, number]; pre: string[] }, b: { core: [number, number, number]; pre: string[] }): number {
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i]! !== b.core[i]!) return a.core[i]! - b.core[i]!;
  }
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i += 1) {
    const x = a.pre[i]!;
    const y = b.pre[i]!;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return x.length - y.length || (x < y ? -1 : 1);
    return xn ? -1 : yn ? 1 : x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

function releaseBase(): string {
  const base = import.meta.env.VITE_OSMAT_RELEASE_BASE?.trim();
  if (!base) return '/releases/osmat/';
  let url: URL;
  try {
    url = new URL(base);
  } catch (cause) {
    throw new ClientReleaseError('release_unavailable', 'invalid_release_base', { cause });
  }
  if (url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(url.href)) {
    throw new ClientReleaseError('release_unavailable', 'invalid_release_base');
  }
  return url.href.replace(/\/+$/, '') + '/';
}

export function clientTarget(): ReleaseTarget {
  const win = typeof window !== 'undefined'
    ? (window as Window & { OsmatAndroidBridge?: { releaseAbi?: () => string } })
    : undefined;
  if (typeof win?.OsmatAndroidBridge?.releaseAbi === 'function') {
    const abi = String(win.OsmatAndroidBridge.releaseAbi() ?? '').trim().toLowerCase();
    if (abi === 'arm64' || abi === 'arm64-v8a') return 'androidArm64';
    if (abi === 'x86_64') return 'androidX86_64';
    throw new ClientReleaseError('unsupported_target');
  }

  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent ?? '') : '';
  if (/Android/i.test(ua)) {
    if (/\b(?:x86_64|x86-64|amd64)\b/i.test(ua)) return 'androidX86_64';
    if (/\b(?:armeabi(?:-v7a)?|armv7\w*|i[3-6]86|x86)\b/i.test(ua)) {
      throw new ClientReleaseError('unsupported_target');
    }
    // Modern Android Chrome/Edge UA Reduction omits ABI (e.g. "Linux; Android 10; K"): default to arm64.
    return 'androidArm64';
  }
  if (/Windows/i.test(ua) && !/Windows Phone|IEMobile/i.test(ua)) return 'windowsDesktop';
  throw new ClientReleaseError('unsupported_target');
}

export function readRelease(value: unknown, target: ReleaseTarget, installed = clientVersion): ClientReleaseInfo {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ClientReleaseError('release_unavailable', 'invalid_manifest');
  }
  const manifest = value as { version?: unknown; assets?: Record<string, { file?: unknown; size?: unknown; sha256?: unknown }> };
  const parsedTag = parseVersion(manifest.version, true);
  const parsedInstalled = parseVersion(installed, false);
  const tag = manifest.version as string;
  const asset = manifest.assets && typeof manifest.assets === 'object' ? manifest.assets[target] : undefined;
  const file = `Osmat-${tag}-${filenames[target]}`;
  if (!asset || typeof asset !== 'object' || asset.file !== file ||
      typeof asset.size !== 'number' || !Number.isSafeInteger(asset.size) || asset.size <= 0 ||
      typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(asset.sha256)) {
    throw new ClientReleaseError('release_unavailable', 'invalid_asset');
  }
  return {
    tag,
    target,
    newer: compareVersions(parsedTag, parsedInstalled) > 0,
    url: releaseBase() + file,
    size: asset.size,
    sha256: asset.sha256,
  };
}

function makeAbortError(): Error {
  if (typeof DOMException !== 'undefined') return new DOMException('Update check aborted', 'AbortError');
  const err = new Error('Update check aborted');
  err.name = 'AbortError';
  return err;
}

export async function checkClientRelease(options: CheckClientReleaseOptions = {}): Promise<ClientReleaseInfo> {
  const target = clientTarget();
  const base = releaseBase();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new ClientReleaseError('network_offline');
  }
  if (options.signal?.aborted) throw makeAbortError();

  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : CLIENT_RELEASE_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onCallerAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });

  try {
    const response = await fetch(base + 'latest.json', {
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    if (!response.ok) throw new ClientReleaseError('release_unavailable');
    const payload: unknown = await response.json();
    return readRelease(payload, target);
  } catch (err) {
    if (err instanceof ClientReleaseError) throw err;
    if (options.signal?.aborted) throw makeAbortError();
    if (timedOut || (err instanceof Error && err.name === 'TimeoutError')) {
      throw new ClientReleaseError('request_timeout', 'request_timeout', { cause: err });
    }
    if ((err as { name?: string } | null)?.name === 'AbortError') throw makeAbortError();
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new ClientReleaseError('network_offline', 'network_offline', { cause: err });
    }
    throw new ClientReleaseError('release_unavailable', 'release_unavailable', { cause: err });
  } finally {
    globalThis.clearTimeout(timer);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
}
