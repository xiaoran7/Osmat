/// <reference types="vite/client" />
import { version } from '../../package.json';

export const clientVersion = version;

function releaseBase() {
  const base = import.meta.env.VITE_OSMAT_RELEASE_BASE?.trim();
  if (!base) return '/releases/osmat/';
  const url = new URL(base);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('invalid_release_base');
  }
  return url.href.replace(/\/+$/, '') + '/';
}

const filenames = {
  windowsDesktop: 'windows-x64.zip',
  androidArm64: 'android-arm64-release.apk',
  androidX86_64: 'android-x86_64-release.apk',
};
export type ReleaseTarget = keyof typeof filenames;

export function clientTarget(): ReleaseTarget {
  const bridge = (window as Window & { OsmatAndroidBridge?: { releaseAbi?: () => string } }).OsmatAndroidBridge;
  if (bridge?.releaseAbi) return bridge.releaseAbi() === 'x86_64' ? 'androidX86_64' : 'androidArm64';
  return /Android/i.test(navigator.userAgent) ? 'androidArm64' : 'windowsDesktop';
}

export function readRelease(value: unknown, target: ReleaseTarget, installed = clientVersion) {
  const manifest = value as { version?: string; assets?: Record<string, { file: string; size: number; sha256: string }> };
  const tag = manifest?.version;
  if (typeof tag !== 'string' || !/^v\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(tag)) throw new Error('invalid_version');
  const asset = manifest.assets?.[target];
  const file = `Osmat-${tag}-${filenames[target]}`;
  if (asset?.file !== file || !Number.isSafeInteger(asset.size) || asset.size <= 0 ||
      typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(asset.sha256)) throw new Error('invalid_asset');
  const current = installed.split('.').map(Number);
  const delta = tag.slice(1).split('.').map((part, index) => Number(part) - current[index]!);
  const newer = (delta.find(part => part !== 0) ?? 0) > 0;
  return { tag, newer, url: releaseBase() + file, size: asset.size, sha256: asset.sha256 };
}

export async function checkClientRelease() {
  const response = await fetch(releaseBase() + 'latest.json', {
    credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error('release_unavailable');
  return readRelease(await response.json(), clientTarget());
}
