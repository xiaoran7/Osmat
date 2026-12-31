import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import {
  archiveDeliverables,
  assertClientReleaseBaseConfigured,
  readConfiguredReleaseBase,
  verifyReleaseChecksums,
} from '../../../scripts/release-sync.mjs';
import {
  RELEASE_ASSET_SUFFIXES,
  formatChecksumManifest,
  parseChecksumManifest,
} from '../../../scripts/release-checksums.mjs';
import {
  bundleDesktopHub,
  formatHubBundleVersionStamp,
  resolveWinDriverPath,
  syncPlaywrightCore,
} from '../../../scripts/bundle-desktop-hub.mjs';
import { readRelease } from '../../web/src/lib/clientRelease';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFixtureFile(filePath: string, content: string | Buffer): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
}

/**
 * Builds a minimal valid ZIP archive containing a single file entry (stored or deflated).
 */
function createSingleEntryZip(entryName: string, data: Buffer, compress: boolean): Buffer {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const payload = compress ? deflateRawSync(data) : data;
  const method = compress ? 8 : 0;

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(method, 8);
  localHeader.writeUInt32LE(0, 14);
  localHeader.writeUInt32LE(payload.length, 18);
  localHeader.writeUInt32LE(data.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);

  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0, 8);
  centralHeader.writeUInt16LE(method, 10);
  centralHeader.writeUInt32LE(0, 16);
  centralHeader.writeUInt32LE(payload.length, 20);
  centralHeader.writeUInt32LE(data.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt32LE(0, 42);

  const cdOffset = localHeader.length + nameBuf.length + payload.length;
  const cdSize = centralHeader.length + nameBuf.length;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, nameBuf, payload, centralHeader, nameBuf, eocd]);
}

function createFakeApk(version: string, opts: { utf16le?: boolean; compress?: boolean } = {}): Buffer {
  const manifestData = opts.utf16le
    ? Buffer.concat([
        Buffer.from([0x03, 0x00, 0x08, 0x00]),
        Buffer.from(`versionName\0${version}\0dev.tanner.osmat\0`, 'utf16le'),
      ])
    : Buffer.from(`<manifest package="dev.tanner.osmat" android:versionName="${version}" />`, 'utf8');
  return createSingleEntryZip('AndroidManifest.xml', manifestData, opts.compress ?? true);
}

function sha256Of(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function createPeVersionStringStruct(key: string, value: string): Buffer {
  const keyBuf = Buffer.from(`${key}\0`, 'utf16le');
  const padLen = (6 + keyBuf.length) % 4 === 0 ? 0 : 2;
  const valBuf = Buffer.from(`${value}\0`, 'utf16le');
  const wLength = 6 + keyBuf.length + padLen + valBuf.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(wLength, 0);
  header.writeUInt16LE(value.length + 1, 2);
  header.writeUInt16LE(1, 4);
  return Buffer.concat([header, keyBuf, Buffer.alloc(padLen), valBuf]);
}

function createFakePeExe(
  version: string,
  opts: { fileVersion?: string; productVersion?: string; extraUtf8?: string; omitVersionInfo?: boolean } = {},
): Buffer {
  const parts: Buffer[] = [Buffer.from('MZ\x90\x00', 'latin1')];
  if (!opts.omitVersionInfo) {
    parts.push(
      createPeVersionStringStruct('FileVersion', opts.fileVersion ?? `${version}.0`),
      createPeVersionStringStruct('ProductVersion', opts.productVersion ?? version),
    );
  }
  if (opts.extraUtf8) {
    parts.push(Buffer.from(opts.extraUtf8, 'utf8'));
  }
  return Buffer.concat(parts);
}

function createReleaseWorkspace(opts: {
  version: string;
  hubVersion?: string;
  hubBody?: string;
  controlVersion?: string;
  desktopVersion?: string;
  desktopOmitPe?: boolean;
  desktopExtraUtf8?: string;
  driverVersion?: string;
  driverPeVersion?: string;
  runnerNativeVersion?: string;
  runnerVersion?: string;
  pinnedRunnerVersion?: string;
  arm64ApkVersion?: string;
  x86ApkVersion?: string;
  arm64Utf16?: boolean;
}) {
  const rootDir = makeTempDir('osmat-release-fixture-');
  const deliverablesDir = join(rootDir, 'deliverables');
  mkdirSync(deliverablesDir, { recursive: true });
  const releaseDir = join(rootDir, 'apps/desktop-win/target/release');
  const pinnedRunnerVersion = opts.pinnedRunnerVersion ?? '2.8.81';

  writeFixtureFile(join(rootDir, 'package.json'), `${JSON.stringify({ version: opts.version }, null, 2)}\n`);
  writeFixtureFile(
    join(rootDir, 'agenthub-compat.json'),
    `${JSON.stringify({ schema_version: 2, runner: { version: pinnedRunnerVersion } }, null, 2)}\n`,
  );
  const hubStamp = formatHubBundleVersionStamp(opts.hubVersion ?? opts.version);
  writeFixtureFile(
    join(releaseDir, 'hub/osmat-hub.mjs'),
    `${hubStamp}\n${opts.hubBody ?? `export const SERVER_VERSION = "${opts.hubVersion ?? opts.version}";`}\n`,
  );
  const controlStamp = formatHubBundleVersionStamp(opts.controlVersion ?? opts.version);
  writeFixtureFile(join(releaseDir, 'hub/osmat-control.mjs'), `${controlStamp}\nexport {};\n`);
  writeFixtureFile(
    join(releaseDir, 'osmat-desktop.exe'),
    createFakePeExe(opts.desktopVersion ?? opts.version, {
      omitVersionInfo: opts.desktopOmitPe,
      extraUtf8: opts.desktopExtraUtf8,
    }),
  );
  writeFixtureFile(
    join(releaseDir, 'osmat-win-driver.exe'),
    opts.driverPeVersion
      ? createFakePeExe(opts.driverPeVersion)
      : Buffer.from(`osmat-win-driver\0${opts.driverVersion ?? opts.version}\0`, 'utf8'),
  );
  writeFixtureFile(
    join(releaseDir, 'osmat-runner-native.exe'),
    Buffer.from(`osmat-runner-native ${opts.runnerNativeVersion ?? opts.version}\0`, 'utf8'),
  );
  for (const [rel, content] of [
    ['icon.ico', 'fake-ico'],
    ['hub/quickjs.wasm', 'fake-wasm'],
    ['hub/node.exe', 'fake-node'],
    ['hub/NODE-LICENSE.txt', 'MIT'],
    ['runner/osmat-runner.exe', `agenthub-runner\0${opts.runnerVersion ?? pinnedRunnerVersion}\0`],
    ['runner/AGENTHUB-LICENSE.txt', 'MIT'],
    ['hub/node_modules/playwright-core/package.json', '{"name":"playwright-core","version":"1.0.0"}\n'],
  ] as const) {
    writeFixtureFile(join(releaseDir, rel), content);
  }
  writeFixtureFile(
    join(rootDir, 'apps/android-edge/app/build/outputs/apk/arm64/release/app-arm64-release.apk'),
    createFakeApk(opts.arm64ApkVersion ?? opts.version, { utf16le: opts.arm64Utf16 ?? false, compress: true }),
  );
  writeFixtureFile(
    join(rootDir, 'apps/android-edge/app/build/outputs/apk/x86_64/release/app-x86_64-release.apk'),
    createFakeApk(opts.x86ApkVersion ?? opts.version, { utf16le: true, compress: false }),
  );

  const createWindowsZip = (_r: string, _w: string, zipPath: string) => {
    writeFileSync(zipPath, createSingleEntryZip('osmat-desktop.exe', Buffer.from(`zip-${opts.version}`), true));
  };

  return { rootDir, deliverablesDir, createWindowsZip };
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('release-sync.mjs latest.json emission and freshness checks', () => {
  it('writes latest.json atomically with valid SHA-256 digests accepted by clientRelease.readRelease and cleans prior versions after verification', () => {
    vi.stubEnv('VITE_OSMAT_RELEASE_BASE', 'https://updates.example.org/osmat');
    const { rootDir, deliverablesDir, createWindowsZip } = createReleaseWorkspace({
      version: '2.10.7',
      arm64Utf16: true,
    });

    // Seed older installers and stale checksum manifest that must be removed only after verification.
    const oldZip = join(deliverablesDir, 'Osmat-v2.10.6-windows-x64.zip');
    const oldApk = join(deliverablesDir, 'Osmat-v2.10.6-android-arm64-release.apk');
    const oldChecksums = join(deliverablesDir, 'Osmat-v2.10.6-SHA256.txt');
    writeFileSync(oldZip, 'old-zip');
    writeFileSync(oldApk, 'old-apk');
    writeFileSync(oldChecksums, '0'.repeat(64) + '  Osmat-v2.10.6-windows-x64.zip\n');

    const { latestPath, checksumPath, manifest } = archiveDeliverables({
      rootDir,
      deliverablesDir,
      windowsOnly: false,
      createWindowsZip,
    });

    expect(existsSync(latestPath)).toBe(true);
    expect(existsSync(checksumPath)).toBe(true);
    expect(existsSync(oldZip)).toBe(false);
    expect(existsSync(oldApk)).toBe(false);
    expect(existsSync(oldChecksums)).toBe(false);
    expect(readdirSync(deliverablesDir).filter((f) => f.startsWith('.latest.json') || f.startsWith('.Osmat-'))).toEqual([]);

    const onDisk = JSON.parse(readFileSync(latestPath, 'utf8'));
    expect(onDisk).toEqual(manifest);
    expect(onDisk.version).toBe('v2.10.7');

    const rawChecksums = readFileSync(checksumPath, 'utf8');
    expect(rawChecksums.includes('\r')).toBe(false);
    expect(rawChecksums.endsWith('\n')).toBe(true);
    const parsedChecksums = parseChecksumManifest(rawChecksums);
    expect(parsedChecksums.map((entry) => entry.file)).toEqual([
      'Osmat-v2.10.7-android-arm64-release.apk',
      'Osmat-v2.10.7-android-x86_64-release.apk',
      'Osmat-v2.10.7-windows-x64.zip',
    ]);
    for (const entry of parsedChecksums) {
      expect(entry.sha256).toBe(sha256Of(join(deliverablesDir, entry.file)));
    }
    expect(verifyReleaseChecksums({ rootDir, deliverablesDir }).entries).toEqual(parsedChecksums);

    for (const [target, file] of [
      ['windowsDesktop', 'Osmat-v2.10.7-windows-x64.zip'],
      ['androidArm64', 'Osmat-v2.10.7-android-arm64-release.apk'],
      ['androidX86_64', 'Osmat-v2.10.7-android-x86_64-release.apk'],
    ] as const) {
      const assetPath = join(deliverablesDir, file);
      expect(onDisk.assets[target]).toEqual({
        file,
        size: readFileSync(assetPath).length,
        sha256: sha256Of(assetPath),
      });
      const parsed = readRelease(onDisk, target, '2.10.6');
      expect(parsed.tag).toBe('v2.10.7');
      expect(parsed.newer).toBe(true);
      expect(parsed.sha256).toBe(sha256Of(assetPath));
      expect(parsed.url).toBe(`https://updates.example.org/osmat/${file}`);
    }
  });

  it('preserves verified same-version Android entries during --windows-only and fails if latest.json references deleted Android files', () => {
    vi.stubEnv('VITE_OSMAT_RELEASE_BASE', '');
    const { rootDir, deliverablesDir, createWindowsZip } = createReleaseWorkspace({ version: '2.10.7' });

    // Initial full archive creates all 3 assets, latest.json, and SHA256.txt for v2.10.7.
    archiveDeliverables({ rootDir, deliverablesDir, windowsOnly: false, createWindowsZip });
    const arm64Path = join(deliverablesDir, 'Osmat-v2.10.7-android-arm64-release.apk');
    const oldWinZip = join(deliverablesDir, 'Osmat-v2.10.6-windows-x64.zip');
    const oldChecksums = join(deliverablesDir, 'Osmat-v2.10.6-SHA256.txt');
    writeFileSync(oldWinZip, 'old-win');
    writeFileSync(oldChecksums, '0'.repeat(64) + '  Osmat-v2.10.6-windows-x64.zip\n');

    // Re-archive --windows-only: Android entries preserved in both latest.json and SHA256.txt; old Windows zip & old checksums cleaned.
    const { manifest, checksumPath } = archiveDeliverables({
      rootDir,
      deliverablesDir,
      windowsOnly: true,
      createWindowsZip,
    });
    expect(existsSync(oldWinZip)).toBe(false);
    expect(existsSync(oldChecksums)).toBe(false);
    expect(readRelease(manifest, 'windowsDesktop', '2.10.6').tag).toBe('v2.10.7');
    expect(readRelease(manifest, 'androidArm64', '2.10.6').sha256).toBe(sha256Of(arm64Path));
    expect(readRelease(manifest, 'androidX86_64', '2.10.6').tag).toBe('v2.10.7');
    const preservedChecksums = parseChecksumManifest(readFileSync(checksumPath, 'utf8'));
    expect(preservedChecksums.map((entry) => entry.file)).toEqual([
      'Osmat-v2.10.7-android-arm64-release.apk',
      'Osmat-v2.10.7-android-x86_64-release.apk',
      'Osmat-v2.10.7-windows-x64.zip',
    ]);
    expect(verifyReleaseChecksums({ rootDir, deliverablesDir }).entries).toEqual(preservedChecksums);

    // Tamper with a preserved Android APK on disk and ensure --windows-only fails before deleting prior deliverables/checksums.
    const originalArm64 = readFileSync(arm64Path);
    writeFileSync(arm64Path, createFakeApk('2.10.7', { utf16le: true, compress: false }));
    writeFileSync(oldWinZip, 'must-remain-tampered');
    writeFileSync(oldChecksums, 'must-remain-checksums');
    expect(() =>
      archiveDeliverables({
        rootDir,
        deliverablesDir,
        windowsOnly: true,
        createWindowsZip,
      }),
    ).toThrow(/does not match file on disk/);
    expect(existsSync(oldWinZip)).toBe(true);
    expect(existsSync(oldChecksums)).toBe(true);
    writeFileSync(arm64Path, originalArm64);

    // Now delete one Android APK referenced by latest.json and ensure --windows-only fails before deleting prior installers.
    rmSync(arm64Path);
    writeFileSync(oldWinZip, 'must-remain');
    expect(() =>
      archiveDeliverables({
        rootDir,
        deliverablesDir,
        windowsOnly: true,
        createWindowsZip,
      }),
    ).toThrow(/references missing Android asset Osmat-v2\.10\.7-android-arm64-release\.apk/);
    expect(existsSync(oldWinZip)).toBe(true);
    expect(existsSync(oldChecksums)).toBe(true);
  });

  it('fails before copying or deleting prior installers when hub/osmat-hub.mjs or an APK has a mismatched embedded version', () => {
    const staleHub = createReleaseWorkspace({ version: '2.10.7', hubVersion: '2.10.6' });
    const priorZip = join(staleHub.deliverablesDir, 'Osmat-v2.10.6-windows-x64.zip');
    writeFileSync(priorZip, 'keep-me');

    expect(() =>
      archiveDeliverables({
        rootDir: staleHub.rootDir,
        deliverablesDir: staleHub.deliverablesDir,
        windowsOnly: false,
        createWindowsZip: staleHub.createWindowsZip,
      }),
    ).toThrow(/Stale desktop hub bundle/);
    expect(existsSync(priorZip)).toBe(true);
    expect(existsSync(join(staleHub.deliverablesDir, 'Osmat-v2.10.7-windows-x64-desktop.exe'))).toBe(false);

    const staleApk = createReleaseWorkspace({ version: '2.10.7', arm64ApkVersion: '2.10.6' });
    const priorApk = join(staleApk.deliverablesDir, 'Osmat-v2.10.6-android-arm64-release.apk');
    writeFileSync(priorApk, 'keep-apk');

    expect(() =>
      archiveDeliverables({
        rootDir: staleApk.rootDir,
        deliverablesDir: staleApk.deliverablesDir,
        windowsOnly: false,
        createWindowsZip: staleApk.createWindowsZip,
      }),
    ).toThrow(/Stale Android APK/);
    expect(existsSync(priorApk)).toBe(true);
    expect(existsSync(join(staleApk.deliverablesDir, 'Osmat-v2.10.7-android-arm64-release.apk'))).toBe(false);
  });

  it('rejects stale hub bundles carrying matching dependency literals and stale or unversioned Windows executables before copying or deleting deliverables', () => {
    // Stale v2.10.9 hub bundle whose body contains a matching dependency literal "2.11.1".
    const staleHubWithDepLiteral = createReleaseWorkspace({
      version: '2.11.1',
      hubVersion: '2.10.9',
      hubBody: 'const depVersion = "2.11.1"; export const SERVER_VERSION = "2.10.9";',
    });
    const keepPriorHub = join(staleHubWithDepLiteral.deliverablesDir, 'Osmat-v2.10.9-windows-x64.zip');
    writeFileSync(keepPriorHub, 'keep-me');
    expect(() =>
      archiveDeliverables({
        rootDir: staleHubWithDepLiteral.rootDir,
        deliverablesDir: staleHubWithDepLiteral.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: staleHubWithDepLiteral.createWindowsZip,
      }),
    ).toThrow(/Stale desktop hub bundle/);
    expect(existsSync(keepPriorHub)).toBe(true);
    expect(existsSync(join(staleHubWithDepLiteral.deliverablesDir, 'Osmat-v2.11.1-windows-x64-desktop.exe'))).toBe(false);

    // Stale osmat-desktop.exe with PE VS_VERSIONINFO 2.10.9 even if body happens to contain "2.11.1".
    const staleDesktopExe = createReleaseWorkspace({
      version: '2.11.1',
      desktopVersion: '2.10.9',
      desktopExtraUtf8: 'dep-version="2.11.1"',
    });
    const keepPriorDesktop = join(staleDesktopExe.deliverablesDir, 'Osmat-v2.10.9-windows-x64.zip');
    writeFileSync(keepPriorDesktop, 'keep-me');
    expect(() =>
      archiveDeliverables({
        rootDir: staleDesktopExe.rootDir,
        deliverablesDir: staleDesktopExe.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: staleDesktopExe.createWindowsZip,
      }),
    ).toThrow(/Stale Windows executable.*PE FileVersion "2\.10\.9\.0"/);
    expect(existsSync(keepPriorDesktop)).toBe(true);
    expect(existsSync(join(staleDesktopExe.deliverablesDir, 'Osmat-v2.11.1-windows-x64-desktop.exe'))).toBe(false);

    // Unversioned osmat-desktop.exe (missing PE VS_VERSIONINFO) is rejected.
    const missingPeDesktop = createReleaseWorkspace({
      version: '2.11.1',
      desktopOmitPe: true,
      desktopExtraUtf8: '2.11.1',
    });
    expect(() =>
      archiveDeliverables({
        rootDir: missingPeDesktop.rootDir,
        deliverablesDir: missingPeDesktop.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: missingPeDesktop.createWindowsZip,
      }),
    ).toThrow(/missing PE VS_VERSIONINFO/);

    // Stale osmat-win-driver.exe (Cargo UTF-8 embedded version 2.10.9) is rejected before copying.
    const staleDriver = createReleaseWorkspace({ version: '2.11.1', driverVersion: '2.10.9' });
    const keepPriorDriver = join(staleDriver.deliverablesDir, 'Osmat-v2.10.9-windows-x64.zip');
    writeFileSync(keepPriorDriver, 'keep-me');
    expect(() =>
      archiveDeliverables({
        rootDir: staleDriver.rootDir,
        deliverablesDir: staleDriver.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: staleDriver.createWindowsZip,
      }),
    ).toThrow(/Stale Windows executable.*osmat-win-driver\.exe/);
    expect(existsSync(keepPriorDriver)).toBe(true);
    expect(existsSync(join(staleDriver.deliverablesDir, 'Osmat-v2.11.1-windows-x64-win-driver.exe'))).toBe(false);

    // Stale PE VS_VERSIONINFO on osmat-win-driver.exe is also rejected.
    const staleDriverPe = createReleaseWorkspace({ version: '2.11.1', driverPeVersion: '2.10.9' });
    expect(() =>
      archiveDeliverables({
        rootDir: staleDriverPe.rootDir,
        deliverablesDir: staleDriverPe.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: staleDriverPe.createWindowsZip,
      }),
    ).toThrow(/Stale Windows executable.*PE FileVersion "2\.10\.9\.0"/);
  });

  it('parses Vite .env export prefixes and unquoted inline # comments while preserving quoted # and rejecting non-HTTPS URLs', () => {
    const rootDir = makeTempDir('osmat-dotenv-fixture-');
    const envPath = join(rootDir, 'apps/web/.env.local');

    writeFixtureFile(envPath, 'export VITE_OSMAT_RELEASE_BASE=https://updates.example.org/osmat # production CDN\n');
    expect(readConfiguredReleaseBase({ rootDir, env: {} })).toEqual({
      value: 'https://updates.example.org/osmat',
      source: 'apps/web/.env.local',
    });
    expect(assertClientReleaseBaseConfigured({ rootDir, env: {}, allowRelative: false })).toBe(
      'https://updates.example.org/osmat/',
    );

    writeFixtureFile(envPath, 'export   VITE_OSMAT_RELEASE_BASE = "https://updates.example.org/osmat" # trailing comment\n');
    expect(assertClientReleaseBaseConfigured({ rootDir, env: {}, allowRelative: false })).toBe(
      'https://updates.example.org/osmat/',
    );

    // Preserve # inside quotes so URL validation rejects hashes instead of silently truncating.
    writeFixtureFile(envPath, 'VITE_OSMAT_RELEASE_BASE="https://updates.example.org/osmat#frag" # comment\n');
    expect(readConfiguredReleaseBase({ rootDir, env: {} }).value).toBe('https://updates.example.org/osmat#frag');
    expect(() => assertClientReleaseBaseConfigured({ rootDir, env: {}, allowRelative: false })).toThrow(/must be https:\/\//);

    writeFixtureFile(envPath, "VITE_OSMAT_RELEASE_BASE='https://updates.example.org/osmat#frag'\n");
    expect(readConfiguredReleaseBase({ rootDir, env: {} }).value).toBe('https://updates.example.org/osmat#frag');
    expect(() => assertClientReleaseBaseConfigured({ rootDir, env: {}, allowRelative: false })).toThrow(/must be https:\/\//);

    // Reject non-HTTPS URLs.
    for (const suffix of ['?', '#', '?#']) {
      const env = { VITE_OSMAT_RELEASE_BASE: 'https://updates.example.org/osmat' + suffix };
      expect(() => assertClientReleaseBaseConfigured({ rootDir, env })).toThrow(/without credentials, query, or hash/);
    }

    writeFixtureFile(envPath, 'export VITE_OSMAT_RELEASE_BASE=http://updates.example.org/osmat # insecure\n');
    expect(() => assertClientReleaseBaseConfigured({ rootDir, env: {}, allowRelative: false })).toThrow(/must be https:\/\//);
  });

  it('verifies Osmat-v<X.Y.Z>-SHA256.txt against latest.json and disk and fails fast on missing, tampered, or malformed manifests', () => {
    const { rootDir, deliverablesDir, createWindowsZip } = createReleaseWorkspace({ version: '2.10.7' });
    const { checksumPath } = archiveDeliverables({
      rootDir,
      deliverablesDir,
      windowsOnly: false,
      createWindowsZip,
    });

    const originalManifest = readFileSync(checksumPath, 'utf8');
    expect(verifyReleaseChecksums({ rootDir, deliverablesDir }).entries).toHaveLength(3);

    // Tampered hash inside SHA256.txt fails fast against latest.json.
    const flipped = `${originalManifest[0] === 'a' ? 'b' : 'a'}${originalManifest.slice(1)}`;
    writeFileSync(checksumPath, flipped, 'utf8');
    expect(() => verifyReleaseChecksums({ rootDir, deliverablesDir })).toThrow(/SHA-256 mismatch between Osmat-v2\.10\.7-SHA256\.txt and latest\.json/);

    // Missing asset entry in SHA256.txt fails fast.
    const lines = originalManifest.trimEnd().split('\n');
    writeFileSync(checksumPath, `${lines.slice(0, 2).join('\n')}\n`, 'utf8');
    expect(() => verifyReleaseChecksums({ rootDir, deliverablesDir })).toThrow(/missing asset listed in latest\.json/);

    // Extra unexpected entry in SHA256.txt fails fast.
    writeFileSync(checksumPath, `${originalManifest}${'f'.repeat(64)}  Osmat-v2.10.7-extra.bin\n`, 'utf8');
    expect(() => verifyReleaseChecksums({ rootDir, deliverablesDir })).toThrow(/unexpected asset not listed in latest\.json/);

    // CRLF line endings fail fast.
    writeFileSync(checksumPath, originalManifest.replace(/\n/g, '\r\n'), 'utf8');
    expect(() => verifyReleaseChecksums({ rootDir, deliverablesDir })).toThrow(/expected LF line endings/);

    // Restore valid checksum manifest, then tamper with binary bytes on disk (same size) -> fails SHA-256 check.
    writeFileSync(checksumPath, originalManifest, 'utf8');
    const zipPath = join(deliverablesDir, 'Osmat-v2.10.7-windows-x64.zip');
    const originalZip = readFileSync(zipPath);
    const tamperedZip = Buffer.from(originalZip);
    tamperedZip[tamperedZip.length - 1] ^= 0xff;
    writeFileSync(zipPath, tamperedZip);
    expect(() => verifyReleaseChecksums({ rootDir, deliverablesDir })).toThrow(/SHA-256 mismatch on disk for Osmat-v2\.10\.7-windows-x64\.zip/);
    writeFileSync(zipPath, originalZip);

    // Missing binary on disk fails fast.
    rmSync(zipPath);
    expect(() => verifyReleaseChecksums({ rootDir, deliverablesDir })).toThrow(/Missing release asset/);
    writeFileSync(zipPath, originalZip);

    // Missing SHA256.txt fails fast.
    rmSync(checksumPath);
    expect(() => verifyReleaseChecksums({ rootDir, deliverablesDir })).toThrow(/Missing checksum manifest/);

    // Cross-target filename reuse in latest.json is rejected by target-to-filename binding first.
    const latestPath = join(deliverablesDir, 'latest.json');
    const validZipHash = sha256Of(zipPath);
    const validZipSize = originalZip.length;
    const singleZipManifest = `${validZipHash}  Osmat-v2.10.7-windows-x64.zip\n`;
    writeFileSync(checksumPath, singleZipManifest, 'utf8');

    const badHash = `${validZipHash[0] === 'a' ? 'b' : 'a'}${validZipHash.slice(1)}`;
    writeFileSync(
      latestPath,
      JSON.stringify({
        version: 'v2.10.7',
        assets: {
          androidArm64: { file: 'Osmat-v2.10.7-windows-x64.zip', size: validZipSize, sha256: badHash },
          windowsDesktop: { file: 'Osmat-v2.10.7-windows-x64.zip', size: validZipSize, sha256: validZipHash },
        },
      }),
      'utf8',
    );
    expect(() => verifyReleaseChecksums({ rootDir, deliverablesDir })).toThrow(
      /Asset filename mismatch in latest\.json for "androidArm64": expected "Osmat-v2\.10\.7-android-arm64-release\.apk", got "Osmat-v2\.10\.7-windows-x64\.zip"/,
    );

    // Valid --windows-only manifest (omitting Android keys) passes verification.
    writeFileSync(
      latestPath,
      JSON.stringify({
        version: 'v2.10.7',
        assets: {
          windowsDesktop: { file: 'Osmat-v2.10.7-windows-x64.zip', size: validZipSize, sha256: validZipHash },
        },
      }),
      'utf8',
    );
    expect(verifyReleaseChecksums({ rootDir, deliverablesDir }).entries).toEqual([
      { file: 'Osmat-v2.10.7-windows-x64.zip', sha256: validZipHash },
    ]);

    // Swapped Android ABIs fail fast even when files and SHA256.txt hashes match on disk.
    const arm64File = `Osmat-v2.10.7-${RELEASE_ASSET_SUFFIXES.androidArm64}`;
    const x86File = `Osmat-v2.10.7-${RELEASE_ASSET_SUFFIXES.androidX86_64}`;
    const arm64Path = join(deliverablesDir, arm64File);
    const x86Path = join(deliverablesDir, x86File);
    const arm64Hash = sha256Of(arm64Path);
    const x86Hash = sha256Of(x86Path);
    writeFileSync(checksumPath, originalManifest, 'utf8');
    writeFileSync(
      latestPath,
      JSON.stringify({
        version: 'v2.10.7',
        assets: {
          windowsDesktop: { file: 'Osmat-v2.10.7-windows-x64.zip', size: validZipSize, sha256: validZipHash },
          androidArm64: { file: x86File, size: readFileSync(x86Path).length, sha256: x86Hash },
          androidX86_64: { file: arm64File, size: readFileSync(arm64Path).length, sha256: arm64Hash },
        },
      }),
      'utf8',
    );
    expect(() => verifyReleaseChecksums({ rootDir, deliverablesDir })).toThrow(
      /Asset filename mismatch in latest\.json for "androidArm64"/,
    );

    // Stale version filename in latest.json fails fast even when file and SHA256.txt match on disk.
    const staleZipFile = 'Osmat-v2.10.6-windows-x64.zip';
    const staleZipPath = join(deliverablesDir, staleZipFile);
    writeFileSync(staleZipPath, originalZip);
    writeFileSync(checksumPath, `${validZipHash}  ${staleZipFile}\n`, 'utf8');
    writeFileSync(
      latestPath,
      JSON.stringify({
        version: 'v2.10.7',
        assets: {
          windowsDesktop: { file: staleZipFile, size: validZipSize, sha256: validZipHash },
        },
      }),
      'utf8',
    );
    expect(() => verifyReleaseChecksums({ rootDir, deliverablesDir })).toThrow(
      /Asset filename mismatch in latest\.json for "windowsDesktop": expected "Osmat-v2\.10\.7-windows-x64\.zip", got "Osmat-v2\.10\.6-windows-x64\.zip"/,
    );
    rmSync(staleZipPath, { force: true });

    // Valid 5-asset published manifest (ZIP + standalone desktop/driver EXEs + dual-ABI APKs) passes verification.
    const desktopExeFile = `Osmat-v2.10.7-${RELEASE_ASSET_SUFFIXES.windowsDesktopApp}`;
    const driverExeFile = `Osmat-v2.10.7-${RELEASE_ASSET_SUFFIXES.windowsDriver}`;
    const desktopExePath = join(deliverablesDir, desktopExeFile);
    const driverExePath = join(deliverablesDir, driverExeFile);
    const desktopExeHash = sha256Of(desktopExePath);
    const driverExeHash = sha256Of(driverExePath);
    const fiveAssetEntries = [
      { file: arm64File, sha256: arm64Hash },
      { file: x86File, sha256: x86Hash },
      { file: desktopExeFile, sha256: desktopExeHash },
      { file: driverExeFile, sha256: driverExeHash },
      { file: 'Osmat-v2.10.7-windows-x64.zip', sha256: validZipHash },
    ];
    writeFileSync(checksumPath, formatChecksumManifest(fiveAssetEntries), 'utf8');
    writeFileSync(
      latestPath,
      JSON.stringify({
        version: 'v2.10.7',
        assets: {
          windowsDesktop: { file: 'Osmat-v2.10.7-windows-x64.zip', size: validZipSize, sha256: validZipHash },
          windowsDesktopApp: { file: desktopExeFile, size: readFileSync(desktopExePath).length, sha256: desktopExeHash },
          windowsDriver: { file: driverExeFile, size: readFileSync(driverExePath).length, sha256: driverExeHash },
          androidArm64: { file: arm64File, size: readFileSync(arm64Path).length, sha256: arm64Hash },
          androidX86_64: { file: x86File, size: readFileSync(x86Path).length, sha256: x86Hash },
        },
      }),
      'utf8',
    );
    expect(verifyReleaseChecksums({ rootDir, deliverablesDir }).entries).toEqual(fiveAssetEntries);

    // Swapped standalone Windows EXE filenames fail fast even when files and SHA256.txt hashes match on disk.
    writeFileSync(
      latestPath,
      JSON.stringify({
        version: 'v2.10.7',
        assets: {
          windowsDesktop: { file: 'Osmat-v2.10.7-windows-x64.zip', size: validZipSize, sha256: validZipHash },
          windowsDesktopApp: { file: driverExeFile, size: readFileSync(driverExePath).length, sha256: driverExeHash },
          windowsDriver: { file: desktopExeFile, size: readFileSync(desktopExePath).length, sha256: desktopExeHash },
          androidArm64: { file: arm64File, size: readFileSync(arm64Path).length, sha256: arm64Hash },
          androidX86_64: { file: x86File, size: readFileSync(x86Path).length, sha256: x86Hash },
        },
      }),
      'utf8',
    );
    expect(() => verifyReleaseChecksums({ rootDir, deliverablesDir })).toThrow(
      /Asset filename mismatch in latest\.json for "windowsDesktopApp": expected "Osmat-v2\.10\.7-windows-x64-desktop\.exe", got "Osmat-v2\.10\.7-windows-x64-win-driver\.exe"/,
    );

    // Unknown / typo target key in latest.json fails fast.
    writeFileSync(checksumPath, singleZipManifest, 'utf8');
    writeFileSync(
      latestPath,
      JSON.stringify({
        version: 'v2.10.7',
        assets: {
          windowsDesktpo: { file: 'Osmat-v2.10.7-windows-x64.zip', size: validZipSize, sha256: validZipHash },
        },
      }),
      'utf8',
    );
    expect(() => verifyReleaseChecksums({ rootDir, deliverablesDir })).toThrow(
      /Unexpected asset target in latest\.json: "windowsDesktpo"/,
    );

    // Formatter enforces deterministic sorting and rejects duplicates.
    const formatted = formatChecksumManifest([
      { file: 'Osmat-v2.10.7-windows-x64.zip', sha256: 'b'.repeat(64) },
      { file: 'Osmat-v2.10.7-android-arm64-release.apk', sha256: 'a'.repeat(64) },
    ]);
    expect(formatted).toBe(
      `${'a'.repeat(64)}  Osmat-v2.10.7-android-arm64-release.apk\n${'b'.repeat(64)}  Osmat-v2.10.7-windows-x64.zip\n`,
    );
    expect(() =>
      formatChecksumManifest([
        { file: 'Osmat-v2.10.7-windows-x64.zip', sha256: 'a'.repeat(64) },
        { file: 'Osmat-v2.10.7-windows-x64.zip', sha256: 'b'.repeat(64) },
      ]),
    ).toThrow(/Duplicate checksum asset filename/);
  });
});

describe('bundle-desktop-hub.mjs playwright-core cleanup and driver policy', () => {
  it('deletes stale files in node_modules/playwright-core before copying and rejects debug driver by default', async () => {
    const rootDir = makeTempDir('osmat-bundle-fixture-');
    writeFixtureFile(join(rootDir, 'apps/server/package.json'), JSON.stringify({ version: '2.10.7' }));
    writeFixtureFile(join(rootDir, 'apps/server/src/index.ts'), 'export {};');
    writeFixtureFile(join(rootDir, 'apps/server/src/control-mcp.ts'), 'export {};');

    const fakePlaywright = join(rootDir, 'fake-playwright');
    writeFixtureFile(join(fakePlaywright, 'package.json'), '{"name":"playwright-core","version":"1.0.0"}');
    writeFixtureFile(join(fakePlaywright, 'fresh.js'), 'export const fresh = true;');
    const fakeWasm = join(rootDir, 'fake.wasm');
    writeFixtureFile(fakeWasm, 'wasm-bytes');

    // Only debug driver exists initially -> must fail without explicit dev override.
    const debugDriver = join(rootDir, 'apps/desktop-win/target/debug/osmat-win-driver.exe');
    writeFixtureFile(debugDriver, 'debug-driver');
    expect(() => resolveWinDriverPath(rootDir, { argv: [], env: {} })).toThrow(/Missing release driver binary/);

    // Explicit dev override via flag or env var allows debug driver.
    expect(resolveWinDriverPath(rootDir, { argv: ['--allow-debug-driver'], env: {} })).toEqual({
      path: debugDriver,
      isDebug: true,
    });
    expect(resolveWinDriverPath(rootDir, { argv: [], env: { OSMAT_ALLOW_DEBUG_DRIVER: '1' } })).toEqual({
      path: debugDriver,
      isDebug: true,
    });

    // Stale files in both target playwright-core directories must be removed before copying.
    const resourcesHub = join(rootDir, 'apps/desktop-win/src-tauri/resources/hub');
    const releaseHub = join(rootDir, 'apps/desktop-win/target/release/hub');
    const staleResourceFile = join(resourcesHub, 'node_modules/playwright-core/stale-old.js');
    const staleReleaseFile = join(releaseHub, 'node_modules/playwright-core/stale-release.js');
    writeFixtureFile(staleResourceFile, 'stale');
    writeFixtureFile(staleReleaseFile, 'stale');

    // Direct helper check
    syncPlaywrightCore(fakePlaywright, resourcesHub);
    expect(existsSync(staleResourceFile)).toBe(false);
    expect(existsSync(join(resourcesHub, 'node_modules/playwright-core/fresh.js'))).toBe(true);

    // Full bundleDesktopHub with release driver present cleans both targets and copies release driver.
    writeFixtureFile(staleResourceFile, 'stale-again');
    const releaseDriver = join(rootDir, 'apps/desktop-win/target/release/osmat-win-driver.exe');
    writeFixtureFile(releaseDriver, 'release-driver-bytes');

    let capturedBanner = '';
    const mockEsbuild = {
      async build(cfg: { outdir: string; banner?: { js?: string } }) {
        capturedBanner = cfg.banner?.js ?? '';
        writeFixtureFile(join(cfg.outdir, 'osmat-hub.mjs'), `${capturedBanner}\nexport const v = "2.10.7";`);
        writeFixtureFile(join(cfg.outdir, 'osmat-control.mjs'), 'export {};');
      },
    };

    const result = await bundleDesktopHub({
      rootDir,
      argv: [],
      env: {},
      platform: 'linux',
      esbuild: mockEsbuild,
      playwrightDir: fakePlaywright,
      wasmSrc: fakeWasm,
    });

    expect(capturedBanner.split('\n')[0]).toBe(formatHubBundleVersionStamp('2.10.7'));
    expect(result.driverSrc).toBe(releaseDriver);
    expect(existsSync(staleResourceFile)).toBe(false);
    expect(existsSync(staleReleaseFile)).toBe(false);
    expect(existsSync(join(resourcesHub, 'node_modules/playwright-core/fresh.js'))).toBe(true);
    expect(existsSync(join(releaseHub, 'node_modules/playwright-core/fresh.js'))).toBe(true);
    expect(readFileSync(join(resourcesHub, 'osmat-win-driver.exe'), 'utf8')).toBe('release-driver-bytes');
    expect(readFileSync(join(releaseHub, 'osmat-win-driver.exe'), 'utf8')).toBe('release-driver-bytes');
  });
});
