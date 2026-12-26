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
  formatChecksumManifest,
  parseChecksumManifest,
} from '../../../scripts/release-checksums.mjs';
import {
  bundleDesktopHub,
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

function createReleaseWorkspace(opts: {
  version: string;
  hubVersion?: string;
  arm64ApkVersion?: string;
  x86ApkVersion?: string;
  arm64Utf16?: boolean;
}) {
  const rootDir = makeTempDir('osmat-release-fixture-');
  const deliverablesDir = join(rootDir, 'deliverables');
  mkdirSync(deliverablesDir, { recursive: true });

  writeFixtureFile(join(rootDir, 'package.json'), `${JSON.stringify({ version: opts.version }, null, 2)}\n`);
  writeFixtureFile(
    join(rootDir, 'apps/desktop-win/target/release/hub/osmat-hub.mjs'),
    `/* Osmat Hub */ export const SERVER_VERSION = "${opts.hubVersion ?? opts.version}";\n`,
  );
  writeFixtureFile(join(rootDir, 'apps/desktop-win/target/release/osmat-desktop.exe'), 'desktop-binary-v' + opts.version);
  writeFixtureFile(join(rootDir, 'apps/desktop-win/target/release/osmat-win-driver.exe'), 'driver-binary-v' + opts.version);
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

    // Duplicate asset filenames across targets in latest.json fail fast even if the later target matches SHA256.txt and disk.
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
    expect(() => verifyReleaseChecksums({ rootDir, deliverablesDir })).toThrow(/Duplicate asset filename in latest\.json: "Osmat-v2\.10\.7-windows-x64\.zip"/);

    writeFileSync(
      latestPath,
      JSON.stringify({
        version: 'v2.10.7',
        assets: {
          androidArm64: { file: 'Osmat-v2.10.7-windows-x64.zip', size: validZipSize + 1, sha256: validZipHash },
          windowsDesktop: { file: 'Osmat-v2.10.7-windows-x64.zip', size: validZipSize, sha256: validZipHash },
        },
      }),
      'utf8',
    );
    expect(() => verifyReleaseChecksums({ rootDir, deliverablesDir })).toThrow(/Duplicate asset filename in latest\.json: "Osmat-v2\.10\.7-windows-x64\.zip"/);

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

    const mockEsbuild = {
      async build(cfg: { outdir: string }) {
        writeFixtureFile(join(cfg.outdir, 'osmat-hub.mjs'), 'export const v = "2.10.7";');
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

    expect(result.driverSrc).toBe(releaseDriver);
    expect(existsSync(staleResourceFile)).toBe(false);
    expect(existsSync(staleReleaseFile)).toBe(false);
    expect(existsSync(join(resourcesHub, 'node_modules/playwright-core/fresh.js'))).toBe(true);
    expect(existsSync(join(releaseHub, 'node_modules/playwright-core/fresh.js'))).toBe(true);
    expect(readFileSync(join(resourcesHub, 'osmat-win-driver.exe'), 'utf8')).toBe('release-driver-bytes');
    expect(readFileSync(join(releaseHub, 'osmat-win-driver.exe'), 'utf8')).toBe('release-driver-bytes');
  });
});
