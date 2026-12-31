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

  it.each(['?', '#', '?#'])('rejects empty release URL delimiters (%s)', (suffix) => {
    vi.stubEnv('VITE_OSMAT_RELEASE_BASE', 'https://updates.example.org/osmat' + suffix);
    expect(() => readRelease(manifest, 'windowsDesktop')).toThrow('invalid_release_base');
    vi.stubEnv('VITE_OSMAT_RELEASE_BASE', 'https://updates.example.org/osmat%3F%23');
    expect(readRelease(manifest, 'windowsDesktop').url).toContain('/osmat%3F%23/Osmat-');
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

  it('rejects swapped Android ABIs, stale version filenames, and typo target keys', async () => {
    const swappedAbis = {
      version: 'v2.10.0',
      assets: {
        windowsDesktop: asset('windows-x64.zip', 'v2.10.0'),
        androidArm64: asset('android-x86_64-release.apk', 'v2.10.0'),
        androidX86_64: asset('android-arm64-release.apk', 'v2.10.0'),
      },
    };
    await expectReleaseErrorCode(() => readRelease(swappedAbis, 'androidArm64', '2.9.9'), 'release_unavailable');
    await expectReleaseErrorCode(() => readRelease(swappedAbis, 'androidX86_64', '2.9.9'), 'release_unavailable');

    const staleFilename = {
      version: 'v2.10.0',
      assets: {
        windowsDesktop: asset('windows-x64.zip', 'v2.9.9'),
      },
    };
    await expectReleaseErrorCode(() => readRelease(staleFilename, 'windowsDesktop', '2.9.8'), 'release_unavailable');

    const typoTargetKey = {
      version: 'v2.10.0',
      assets: {
        androidArm64Typo: asset('android-arm64-release.apk', 'v2.10.0'),
      },
    };
    await expectReleaseErrorCode(() => readRelease(typoTargetKey, 'androidArm64', '2.9.9'), 'release_unavailable');
  });

  it('resolves Android bridge ABIs strictly and rejects unsupported ABIs', async () => {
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

  it('defaults modern UA-reduced Android browsers to androidArm64 while rejecting explicit 32-bit Android and non-Windows/Android hosts', async () => {
    stubBrowserEnv({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' });
    expect(clientTarget()).toBe('windowsDesktop');

    // Chrome/Edge UA Reduction & standard Android browser UAs without ABI token -> androidArm64
    stubBrowserEnv({ userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' });
    expect(clientTarget()).toBe('androidArm64');

    stubBrowserEnv({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36' });
    expect(clientTarget()).toBe('androidArm64');

    stubBrowserEnv({ userAgent: 'Mozilla/5.0 (Linux; Android 14; arm64-v8a) AppleWebKit/537.36' });
    expect(clientTarget()).toBe('androidArm64');

    stubBrowserEnv({ userAgent: 'Mozilla/5.0 (Linux; Android 14; x86_64) AppleWebKit/537.36' });
    expect(clientTarget()).toBe('androidX86_64');

    for (const unsupportedUa of [
      'Mozilla/5.0 (Linux; Android 14; armeabi-v7a) AppleWebKit/537.36',
      'Mozilla/5.0 (Linux; Android 11; armv7l) AppleWebKit/537.36',
      'Mozilla/5.0 (Linux; Android 11; x86) AppleWebKit/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15',
    ]) {
      stubBrowserEnv({ userAgent: unsupportedUa });
      await expectReleaseErrorCode(() => clientTarget(), 'unsupported_target');
    }
  });

  it.each(['v2.11.8-rc.01', 'v2.11.8+foo..bar'])('rejects invalid identifiers in %s', tag => {
    expect(() => readRelease(makeManifest(tag), 'windowsDesktop', '2.11.7')).toThrow('invalid_version');
  });

  it('compares numeric prerelease identifiers beyond safe integer precision', () => {
    const release = makeManifest('v2.11.8-rc.9007199254740993');
    expect(readRelease(release, 'windowsDesktop', '2.11.8-rc.9007199254740992').newer).toBe(true);
  });

  it('compares release and prerelease versions accurately and rejects malformed versions', async () => {
    const m2106 = makeManifest('v2.10.6');
    const m2105 = makeManifest('v2.10.5');
    const m2105Rc10 = makeManifest('v2.10.5-rc.10');

    expect(readRelease(m2106, 'windowsDesktop', '2.10.5-rc.1').newer).toBe(true);
    expect(readRelease(m2105, 'windowsDesktop', '2.10.5-rc.1').newer).toBe(true);
    expect(readRelease(m2105Rc10, 'windowsDesktop', '2.10.5-rc.2').newer).toBe(true);
    expect(readRelease(m2105Rc10, 'windowsDesktop', '2.10.5').newer).toBe(false);
    expect(readRelease(m2105, 'windowsDesktop', '2.10.5+build.42').newer).toBe(false);

    for (const badTag of ['2.10.6', 'v2.10', 'v02.10.6', 'v2.10.x']) {
      await expectReleaseErrorCode(() => readRelease(makeManifest(badTag), 'windowsDesktop', '2.10.5'), 'release_unavailable');
    }
    for (const badInstalled of ['', '2.10', '2.01.5', '2.10.5.1', 'invalid']) {
      await expectReleaseErrorCode(() => readRelease(m2106, 'windowsDesktop', badInstalled), 'release_unavailable');
    }
    for (const badManifest of [null, 'corrupted', [], 42]) {
      await expectReleaseErrorCode(() => readRelease(badManifest, 'windowsDesktop', '2.10.5'), 'release_unavailable');
    }
  });

  it('classifies offline, network, timeout, abort (without AbortSignal.any), and valid responses in checkClientRelease', async () => {
    vi.stubEnv('VITE_OSMAT_RELEASE_BASE', '');

    // Offline fails before fetch
    stubBrowserEnv({ onLine: false });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expectReleaseErrorCode(() => checkClientRelease(), 'network_offline');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Unsupported ABI fails before fetch
    stubBrowserEnv({ bridgeAbi: 'armeabi-v7a', onLine: true });
    await expectReleaseErrorCode(() => checkClientRelease(), 'unsupported_target');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Network error, non-2xx, corrupted JSON, missing asset -> release_unavailable
    stubBrowserEnv({ bridgeAbi: 'arm64', onLine: true });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expectReleaseErrorCode(() => checkClientRelease(), 'release_unavailable');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('error', { status: 503 })));
    await expectReleaseErrorCode(() => checkClientRelease(), 'release_unavailable');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{bad json', { status: 200 })));
    await expectReleaseErrorCode(() => checkClientRelease(), 'release_unavailable');

    const missingArm64 = { version: 'v2.10.6', assets: { windowsDesktop: asset('windows-x64.zip', 'v2.10.6') } };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(missingArm64), { status: 200 })));
    await expectReleaseErrorCode(() => checkClientRelease(), 'release_unavailable');

    // Timeout & caller abort without relying on AbortSignal.any (older Android WebView compat)
    const origAny = (AbortSignal as unknown as { any?: unknown }).any;
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true });
    try {
      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      })));
      await expectReleaseErrorCode(() => checkClientRelease({ timeoutMs: 25 }), 'request_timeout');

      const controller = new AbortController();
      const pending = checkClientRelease({ signal: controller.signal, timeoutMs: 5_000 });
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      Object.defineProperty(AbortSignal, 'any', { value: origAny, configurable: true });
    }

    // Valid response includes exact target & label
    stubBrowserEnv({ bridgeAbi: 'x86_64', onLine: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(makeManifest('v9.0.0')), { status: 200 })));
    const result = await checkClientRelease();
    expect(result.target).toBe('androidX86_64');
    expect(RELEASE_TARGET_LABELS[result.target]).toBe('Android x86_64');
    expect(result.tag).toBe('v9.0.0');
    expect(result.newer).toBe(true);
  });

  it('maps the 4 actionable ClientReleaseErrorCode values to distinct English and Chinese diagnostics', () => {
    const codes: ClientReleaseErrorCode[] = [
      'unsupported_target',
      'network_offline',
      'request_timeout',
      'release_unavailable',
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
