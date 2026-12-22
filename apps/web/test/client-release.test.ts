import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkClientRelease,
  ClientReleaseError,
  type ClientReleaseErrorCode,
  clientTarget,
  readRelease,
  RELEASE_TARGET_LABELS,
} from '../src/lib/clientRelease';
import { formatClientReleaseError } from '../src/components/ClientUpdateRow';

const asset = (suffix: string, version = 'v2.10.0') => ({
  file: `Osmat-${version}-${suffix}`,
  url: 'https://example.invalid/redirect',
  size: 4096,
  sha256: 'f'.repeat(64),
});

const makeManifest = (version = 'v2.10.0') => ({
  version,
  assets: {
    windowsDesktop: asset('windows-x64.zip', version),
    androidArm64: asset('android-arm64-release.apk', version),
    androidX86_64: asset('android-x86_64-release.apk', version),
  },
});

const manifest = makeManifest('v2.10.0');

function stubBrowserEnv(opts: { userAgent?: string; onLine?: boolean; bridgeAbi?: string | null }) {
  const win = opts.bridgeAbi !== undefined && opts.bridgeAbi !== null
    ? { OsmatAndroidBridge: { releaseAbi: () => opts.bridgeAbi } }
    : {};
  vi.stubGlobal('window', win);
  vi.stubGlobal('navigator', {
    userAgent: opts.userAgent ?? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    onLine: opts.onLine ?? true,
  });
}

async function expectReleaseErrorCode(fn: () => unknown | Promise<unknown>, code: ClientReleaseErrorCode) {
  try {
    await fn();
    expect.unreachable(`Expected ClientReleaseError(${code})`);
  } catch (err) {
    expect(err).toBeInstanceOf(ClientReleaseError);
    expect((err as ClientReleaseError).code).toBe(code);
  }
}

describe('manual client updates', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('allows a configured HTTPS release directory and rejects plain HTTP', () => {
    vi.stubEnv('VITE_OSMAT_RELEASE_BASE', 'https://updates.example.org/osmat');
    expect(readRelease(manifest, 'windowsDesktop').url).toBe('https://updates.example.org/osmat/Osmat-v2.10.0-windows-x64.zip');
    vi.stubEnv('VITE_OSMAT_RELEASE_BASE', 'http://updates.example.org/');
    expect(() => readRelease(manifest, 'windowsDesktop')).toThrow('invalid_release_base');
  });

  it('compares numeric release components and ignores foreign download URLs', () => {
    vi.stubEnv('VITE_OSMAT_RELEASE_BASE', '');
    const desktop = readRelease(manifest, 'windowsDesktop', '2.9.9');
    expect(desktop.newer).toBe(true);
    expect(desktop.target).toBe('windowsDesktop');
    expect(desktop.url).toBe('/releases/osmat/Osmat-v2.10.0-windows-x64.zip');
    expect(readRelease(manifest, 'androidArm64', '2.10.0').newer).toBe(false);
    expect(readRelease(manifest, 'androidX86_64', '2.10.1').newer).toBe(false);
    expect(readRelease(manifest, 'androidX86_64', '2.9.0').url).toMatch(/x86_64-release\.apk$/);
  });

  it('rejects a different product, bad checksums, unsafe filenames and missing assets', () => {
    for (const patch of [{ file: 'AgentHub.apk' }, { file: '../app.zip' }, { sha256: 'bad' }, { size: -1 }]) {
      expect(() => readRelease({ ...manifest, assets: {
        androidArm64: { ...manifest.assets.androidArm64, ...patch },
      } }, 'androidArm64')).toThrow();
    }
    expect(() => readRelease({}, 'windowsDesktop')).toThrow();
  });

  it('resolves strict Android bridge ABIs and rejects unsupported ABIs', async () => {
    stubBrowserEnv({ bridgeAbi: 'arm64' });
    expect(clientTarget()).toBe('androidArm64');

    stubBrowserEnv({ bridgeAbi: 'arm64-v8a' });
    expect(clientTarget()).toBe('androidArm64');

    stubBrowserEnv({ bridgeAbi: 'x86_64' });
    expect(clientTarget()).toBe('androidX86_64');

    for (const badAbi of ['armeabi-v7a', 'x86', 'mips64', '']) {
      stubBrowserEnv({ bridgeAbi: badAbi });
      await expectReleaseErrorCode(() => clientTarget(), 'unsupported_target');
    }
  });

  it('resolves non-bridge targets strictly for Windows and explicit Android ABIs only', async () => {
    stubBrowserEnv({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' });
    expect(clientTarget()).toBe('windowsDesktop');

    stubBrowserEnv({ userAgent: 'Mozilla/5.0 (Linux; Android 14; arm64-v8a) AppleWebKit/537.36' });
    expect(clientTarget()).toBe('androidArm64');

    stubBrowserEnv({ userAgent: 'Mozilla/5.0 (Linux; Android 14; x86_64) AppleWebKit/537.36' });
    expect(clientTarget()).toBe('androidX86_64');

    for (const unsupportedUa of [
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36',
      'Mozilla/5.0 (Linux; Android 14; armeabi-v7a) AppleWebKit/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15',
    ]) {
      stubBrowserEnv({ userAgent: unsupportedUa });
      await expectReleaseErrorCode(() => clientTarget(), 'unsupported_target');
    }
  });

  it('compares SemVer 2.0.0 prereleases accurately and rejects malformed versions', async () => {
    const m2106 = makeManifest('v2.10.6');
    const m2105 = makeManifest('v2.10.5');
    const m2105Rc10 = makeManifest('v2.10.5-rc.10');

    expect(readRelease(m2106, 'windowsDesktop', '2.10.5-rc.1').newer).toBe(true);
    expect(readRelease(m2105, 'windowsDesktop', '2.10.5-rc.1').newer).toBe(true);
    expect(readRelease(m2105Rc10, 'windowsDesktop', '2.10.5-rc.2').newer).toBe(true);
    expect(readRelease(m2105Rc10, 'windowsDesktop', '2.10.5').newer).toBe(false);
    expect(readRelease(m2105, 'windowsDesktop', '2.10.5+build.42').newer).toBe(false);

    for (const badTag of ['2.10.6', 'v2.10', 'v02.10.6', 'v2.10.x', 'v2.10.6-rc.01']) {
      await expectReleaseErrorCode(() => readRelease(makeManifest(badTag), 'windowsDesktop', '2.10.5'), 'invalid_version');
    }
    for (const badInstalled of ['', '2.10', '2.01.5', '2.10.5.1', '2.10.5-rc.01', 'invalid']) {
      await expectReleaseErrorCode(() => readRelease(m2106, 'windowsDesktop', badInstalled), 'invalid_installed_version');
    }
    for (const badManifest of [null, 'corrupted', [], 42]) {
      await expectReleaseErrorCode(() => readRelease(badManifest, 'windowsDesktop', '2.10.5'), 'invalid_manifest');
    }
  });

  it('classifies offline, network failure, timeout, abort, corrupted manifest, missing asset, and ABI mismatch in checkClientRelease', async () => {
    vi.stubEnv('VITE_OSMAT_RELEASE_BASE', '');

    // Offline
    stubBrowserEnv({ onLine: false });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expectReleaseErrorCode(() => checkClientRelease(), 'network_offline');
    expect(fetchSpy).not.toHaveBeenCalled();

    // ABI mismatch fails before fetch
    stubBrowserEnv({ bridgeAbi: 'armeabi-v7a', onLine: true });
    await expectReleaseErrorCode(() => checkClientRelease(), 'unsupported_target');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Network failure
    stubBrowserEnv({ bridgeAbi: 'arm64', onLine: true });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expectReleaseErrorCode(() => checkClientRelease(), 'release_unavailable');

    // Non-2xx response
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('error', { status: 503 })));
    await expectReleaseErrorCode(() => checkClientRelease(), 'release_unavailable');

    // Corrupted JSON manifest
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{bad json', { status: 200 })));
    await expectReleaseErrorCode(() => checkClientRelease(), 'invalid_manifest');

    // Missing asset for detected ABI
    const missingArm64 = { version: 'v2.10.6', assets: { windowsDesktop: asset('windows-x64.zip', 'v2.10.6') } };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(missingArm64), { status: 200 })));
    await expectReleaseErrorCode(() => checkClientRelease(), 'invalid_asset');

    // Timeout
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new DOMException('Timed out', 'TimeoutError')));
    })));
    await expectReleaseErrorCode(() => checkClientRelease({ timeoutMs: 25 }), 'request_timeout');

    // Caller abort
    const controller = new AbortController();
    const pending = checkClientRelease({ signal: controller.signal, timeoutMs: 5_000 });
    controller.abort();
    await expectReleaseErrorCode(() => pending, 'request_aborted');

    // Valid response includes exact target
    stubBrowserEnv({ bridgeAbi: 'x86_64', onLine: true });
    const valid = makeManifest('v2.10.6');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(valid), { status: 200 })));
    const result = await checkClientRelease();
    expect(result.target).toBe('androidX86_64');
    expect(RELEASE_TARGET_LABELS[result.target]).toBe('Android x86_64');
    expect(result.tag).toBe('v2.10.6');
    expect(result.newer).toBe(true);
  });

  it('maps every ClientReleaseErrorCode to distinct English and Chinese diagnostics', () => {
    const codes: ClientReleaseErrorCode[] = [
      'invalid_release_base',
      'unsupported_target',
      'network_offline',
      'request_timeout',
      'request_aborted',
      'release_unavailable',
      'invalid_manifest',
      'invalid_version',
      'invalid_installed_version',
      'invalid_asset',
    ];
    const enMessages = new Set<string>();
    const zhMessages = new Set<string>();
    for (const code of codes) {
      const err = new ClientReleaseError(code);
      const en = formatClientReleaseError(err, true);
      const zh = formatClientReleaseError(err, false);
      expect(en.length).toBeGreaterThan(0);
      expect(zh.length).toBeGreaterThan(0);
      enMessages.add(en);
      zhMessages.add(zh);
    }
    expect(enMessages.size).toBe(codes.length);
    expect(zhMessages.size).toBe(codes.length);
  });
});
