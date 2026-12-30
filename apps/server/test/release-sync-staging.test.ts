import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { archiveDeliverables } from '../../../scripts/release-sync.mjs';
import { formatHubBundleVersionStamp } from '../../../scripts/bundle-desktop-hub.mjs';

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

function createFakePeExe(version: string, marker = ''): Buffer {
  const parts: Buffer[] = [
    Buffer.from('MZ\x90\x00', 'latin1'),
    createPeVersionStringStruct('FileVersion', `${version}.0`),
    createPeVersionStringStruct('ProductVersion', version),
  ];
  if (marker) parts.push(Buffer.from(marker, 'utf8'));
  return Buffer.concat(parts);
}

function createSingleEntryZip(entryName: string, data: Buffer): Buffer {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const payload = deflateRawSync(data);

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(8, 8);
  localHeader.writeUInt32LE(payload.length, 18);
  localHeader.writeUInt32LE(data.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);

  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(8, 10);
  centralHeader.writeUInt32LE(payload.length, 20);
  centralHeader.writeUInt32LE(data.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);

  const cdOffset = localHeader.length + nameBuf.length + payload.length;
  const cdSize = centralHeader.length + nameBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHeader, nameBuf, payload, centralHeader, nameBuf, eocd]);
}

function createStagingWorkspace(opts: {
  version: string;
  controlVersion?: string;
  runnerNativeVersion?: string;
  runnerNativePeVersion?: string;
  pinnedRunnerVersion?: string;
  omitAgenthubCompat?: boolean;
  embeddedRunnerVersion?: string;
  embeddedRunnerPeVersion?: string;
  embeddedRunnerContent?: Buffer | string;
  stagedRunnerContent?: Buffer | string;
  desktopMarker?: string;
  driverMarker?: string;
  createDeliverablesDir?: boolean;
}) {
  const rootDir = makeTempDir('osmat-release-staging-');
  const deliverablesDir = join(rootDir, 'deliverables');
  if (opts.createDeliverablesDir !== false) {
    mkdirSync(deliverablesDir, { recursive: true });
  }
  const releaseDir = join(rootDir, 'apps/desktop-win/target/release');
  const pinnedRunnerVersion = opts.pinnedRunnerVersion ?? '2.8.81';

  writeFixtureFile(join(rootDir, 'package.json'), `${JSON.stringify({ version: opts.version }, null, 2)}\n`);
  if (!opts.omitAgenthubCompat) {
    writeFixtureFile(
      join(rootDir, 'agenthub-compat.json'),
      `${JSON.stringify({ schema_version: 2, runner: { version: pinnedRunnerVersion } }, null, 2)}\n`,
    );
  }
  writeFixtureFile(
    join(releaseDir, 'hub/osmat-hub.mjs'),
    `${formatHubBundleVersionStamp(opts.version)}\nexport const SERVER_VERSION = "${opts.version}";\n`,
  );
  writeFixtureFile(
    join(releaseDir, 'hub/osmat-control.mjs'),
    `${formatHubBundleVersionStamp(opts.controlVersion ?? opts.version)}\nexport {};\n`,
  );
  writeFixtureFile(
    join(releaseDir, 'osmat-desktop.exe'),
    createFakePeExe(opts.version, opts.desktopMarker ?? 'new-desktop'),
  );
  writeFixtureFile(
    join(releaseDir, 'osmat-win-driver.exe'),
    Buffer.from(`osmat-win-driver\0${opts.version}\0${opts.driverMarker ?? 'new-driver'}`, 'utf8'),
  );
  writeFixtureFile(
    join(releaseDir, 'osmat-runner-native.exe'),
    opts.runnerNativePeVersion
      ? createFakePeExe(opts.runnerNativePeVersion)
      : Buffer.from(`osmat-runner-native ${opts.runnerNativeVersion ?? opts.version}\0`, 'utf8'),
  );
  const embeddedRunnerContent = opts.embeddedRunnerContent
    ?? (opts.embeddedRunnerPeVersion
      ? createFakePeExe(opts.embeddedRunnerPeVersion)
      : Buffer.from(`agenthub-runner\0${opts.embeddedRunnerVersion ?? pinnedRunnerVersion}\0`, 'utf8'));
  writeFixtureFile(join(releaseDir, 'runner/osmat-runner.exe'), embeddedRunnerContent);
  if (opts.stagedRunnerContent !== undefined) {
    writeFixtureFile(
      join(rootDir, 'vendor/agenthub/target/release/agenthub-runner.exe'),
      opts.stagedRunnerContent,
    );
  }
  for (const [rel, content] of [
    ['icon.ico', 'fake-ico'],
    ['hub/quickjs.wasm', 'fake-wasm'],
    ['hub/node.exe', 'fake-node'],
    ['hub/NODE-LICENSE.txt', 'MIT'],
    ['runner/AGENTHUB-LICENSE.txt', 'MIT'],
    ['hub/node_modules/playwright-core/package.json', '{"name":"playwright-core","version":"1.0.0"}\n'],
  ] as const) {
    writeFixtureFile(join(releaseDir, rel), content);
  }

  const createWindowsZip = (_r: string, _w: string, zipPath: string) => {
    writeFileSync(zipPath, createSingleEntryZip('osmat-desktop.exe', Buffer.from(`zip-${opts.version}`)));
  };

  return { rootDir, releaseDir, deliverablesDir, createWindowsZip };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('release-sync.mjs ZIP input validation and atomic staging', () => {
  it('rejects stale osmat-runner-native.exe and stale hub/osmat-control.mjs before creating or mutating deliverablesDir', () => {
    const staleRunner = createStagingWorkspace({
      version: '2.11.7',
      runnerNativeVersion: '2.11.0',
      createDeliverablesDir: false,
    });
    expect(() =>
      archiveDeliverables({
        rootDir: staleRunner.rootDir,
        deliverablesDir: staleRunner.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: staleRunner.createWindowsZip,
      }),
    ).toThrow(/Stale Windows executable.*osmat-runner-native\.exe/);
    expect(existsSync(staleRunner.deliverablesDir)).toBe(false);

    const staleRunnerPe = createStagingWorkspace({
      version: '2.11.7',
      runnerNativePeVersion: '2.11.0',
      createDeliverablesDir: false,
    });
    expect(() =>
      archiveDeliverables({
        rootDir: staleRunnerPe.rootDir,
        deliverablesDir: staleRunnerPe.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: staleRunnerPe.createWindowsZip,
      }),
    ).toThrow(/Stale Windows executable.*PE FileVersion "2\.11\.0\.0"/);
    expect(existsSync(staleRunnerPe.deliverablesDir)).toBe(false);

    const staleControl = createStagingWorkspace({
      version: '2.11.7',
      controlVersion: '2.11.0',
    });
    const priorZip = join(staleControl.deliverablesDir, 'Osmat-v2.11.7-windows-x64.zip');
    writeFileSync(priorZip, 'prior-zip-bytes');
    expect(() =>
      archiveDeliverables({
        rootDir: staleControl.rootDir,
        deliverablesDir: staleControl.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: staleControl.createWindowsZip,
      }),
    ).toThrow(/Stale desktop hub bundle.*osmat-control\.mjs/);
    expect(readFileSync(priorZip, 'utf8')).toBe('prior-zip-bytes');
    expect(existsSync(join(staleControl.deliverablesDir, 'Osmat-v2.11.7-windows-x64-desktop.exe'))).toBe(false);
  });

  it('rejects missing or empty ZIP-only inputs and empty playwright-core before mutating deliverablesDir', () => {
    for (const rel of [
      'icon.ico',
      'hub/quickjs.wasm',
      'hub/node.exe',
      'hub/NODE-LICENSE.txt',
      'runner/osmat-runner.exe',
      'runner/AGENTHUB-LICENSE.txt',
    ]) {
      const ws = createStagingWorkspace({ version: '2.11.7', createDeliverablesDir: false });
      rmSync(join(ws.releaseDir, rel));
      expect(() =>
        archiveDeliverables({
          rootDir: ws.rootDir,
          deliverablesDir: ws.deliverablesDir,
          windowsOnly: true,
          createWindowsZip: ws.createWindowsZip,
        }),
      ).toThrow(/Missing Windows ZIP input/);
      expect(existsSync(ws.deliverablesDir)).toBe(false);
    }

    const emptyFileWs = createStagingWorkspace({ version: '2.11.7', createDeliverablesDir: false });
    writeFileSync(join(emptyFileWs.releaseDir, 'runner/osmat-runner.exe'), '');
    expect(() =>
      archiveDeliverables({
        rootDir: emptyFileWs.rootDir,
        deliverablesDir: emptyFileWs.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: emptyFileWs.createWindowsZip,
      }),
    ).toThrow(/Missing Windows ZIP input.*osmat-runner\.exe/);
    expect(existsSync(emptyFileWs.deliverablesDir)).toBe(false);

    const missingPlaywrightWs = createStagingWorkspace({ version: '2.11.7', createDeliverablesDir: false });
    rmSync(join(missingPlaywrightWs.releaseDir, 'hub/node_modules/playwright-core'), { recursive: true, force: true });
    expect(() =>
      archiveDeliverables({
        rootDir: missingPlaywrightWs.rootDir,
        deliverablesDir: missingPlaywrightWs.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: missingPlaywrightWs.createWindowsZip,
      }),
    ).toThrow(/Missing Windows ZIP input directory or files.*playwright-core/);
    expect(existsSync(missingPlaywrightWs.deliverablesDir)).toBe(false);

    const emptyPlaywrightWs = createStagingWorkspace({ version: '2.11.7', createDeliverablesDir: false });
    rmSync(join(emptyPlaywrightWs.releaseDir, 'hub/node_modules/playwright-core/package.json'));
    expect(() =>
      archiveDeliverables({
        rootDir: emptyPlaywrightWs.rootDir,
        deliverablesDir: emptyPlaywrightWs.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: emptyPlaywrightWs.createWindowsZip,
      }),
    ).toThrow(/Missing Windows ZIP input directory or files.*playwright-core/);
    expect(existsSync(emptyPlaywrightWs.deliverablesDir)).toBe(false);
  });

  it('preserves prior ZIP and standalone EXEs with zero leftover .tmp files when createWindowsZip fails or produces an empty archive', () => {
    const ws = createStagingWorkspace({
      version: '2.11.7',
      desktopMarker: 'v2-desktop-new',
      driverMarker: 'v2-driver-new',
    });

    const zipPath = join(ws.deliverablesDir, 'Osmat-v2.11.7-windows-x64.zip');
    const desktopExePath = join(ws.deliverablesDir, 'Osmat-v2.11.7-windows-x64-desktop.exe');
    const driverExePath = join(ws.deliverablesDir, 'Osmat-v2.11.7-windows-x64-win-driver.exe');
    writeFileSync(zipPath, 'prior-good-zip');
    writeFileSync(desktopExePath, 'prior-good-desktop');
    writeFileSync(driverExePath, 'prior-good-driver');

    expect(() =>
      archiveDeliverables({
        rootDir: ws.rootDir,
        deliverablesDir: ws.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: (_r: string, _w: string, stagedZipPath: string) => {
          expect(stagedZipPath).not.toBe(zipPath);
          writeFileSync(stagedZipPath, 'partial-corrupt-zip');
          throw new Error('simulated zip failure');
        },
      }),
    ).toThrow(/simulated zip failure/);

    expect(readFileSync(zipPath, 'utf8')).toBe('prior-good-zip');
    expect(readFileSync(desktopExePath, 'utf8')).toBe('prior-good-desktop');
    expect(readFileSync(driverExePath, 'utf8')).toBe('prior-good-driver');
    expect(readdirSync(ws.deliverablesDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    expect(() =>
      archiveDeliverables({
        rootDir: ws.rootDir,
        deliverablesDir: ws.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: (_r: string, _w: string, stagedZipPath: string) => {
          writeFileSync(stagedZipPath, '');
        },
      }),
    ).toThrow(/Deliverable verification failed: Osmat-v2\.11\.7-windows-x64\.zip/);

    expect(readFileSync(zipPath, 'utf8')).toBe('prior-good-zip');
    expect(readFileSync(desktopExePath, 'utf8')).toBe('prior-good-desktop');
    expect(readFileSync(driverExePath, 'utf8')).toBe('prior-good-driver');
    expect(readdirSync(ws.deliverablesDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('preserves prior latest.json and older deliverables when writing Osmat-v<version>-SHA256.txt fails', () => {
    const ws = createStagingWorkspace({ version: '2.11.7' });
    const latestPath = join(ws.deliverablesDir, 'latest.json');
    const priorLatest = `${JSON.stringify({
      version: 'v2.11.6',
      assets: {
        windowsDesktop: {
          file: 'Osmat-v2.11.6-windows-x64.zip',
          size: 12,
          sha256: 'a'.repeat(64),
        },
      },
    }, null, 2)}\n`;
    const priorZip = join(ws.deliverablesDir, 'Osmat-v2.11.6-windows-x64.zip');
    writeFileSync(latestPath, priorLatest, 'utf8');
    writeFileSync(priorZip, 'prior-v2.11.6-zip');

    // Occupy the checksum manifest path with a non-empty directory so atomic rename fails deterministically.
    const blockingChecksumDir = join(ws.deliverablesDir, 'Osmat-v2.11.7-SHA256.txt');
    writeFixtureFile(join(blockingChecksumDir, 'lock'), 'block');

    expect(() =>
      archiveDeliverables({
        rootDir: ws.rootDir,
        deliverablesDir: ws.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: ws.createWindowsZip,
      }),
    ).toThrow();

    expect(readFileSync(latestPath, 'utf8')).toBe(priorLatest);
    expect(existsSync(priorZip)).toBe(true);
    expect(readdirSync(ws.deliverablesDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('rejects stale runner/osmat-runner.exe, missing/invalid agenthub-compat.json, and staged SHA-256 mismatch before mutating deliverablesDir', () => {
    // Stale runner version when staged vendor/agenthub/target/release/agenthub-runner.exe is absent (--archive-only).
    const staleRunnerUtf8 = createStagingWorkspace({
      version: '2.11.7',
      pinnedRunnerVersion: '2.8.81',
      embeddedRunnerVersion: '2.8.80',
      createDeliverablesDir: false,
    });
    expect(() =>
      archiveDeliverables({
        rootDir: staleRunnerUtf8.rootDir,
        deliverablesDir: staleRunnerUtf8.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: staleRunnerUtf8.createWindowsZip,
      }),
    ).toThrow(/Stale Windows executable.*osmat-runner\.exe.*agenthub-compat\.json runner\.version v2\.8\.81/);
    expect(existsSync(staleRunnerUtf8.deliverablesDir)).toBe(false);

    // Stale PE VS_VERSIONINFO on runner/osmat-runner.exe is rejected.
    const staleRunnerPe = createStagingWorkspace({
      version: '2.11.7',
      pinnedRunnerVersion: '2.8.81',
      embeddedRunnerPeVersion: '2.8.80',
      createDeliverablesDir: false,
    });
    expect(() =>
      archiveDeliverables({
        rootDir: staleRunnerPe.rootDir,
        deliverablesDir: staleRunnerPe.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: staleRunnerPe.createWindowsZip,
      }),
    ).toThrow(/Stale Windows executable.*PE FileVersion "2\.8\.80\.0".*agenthub-compat\.json runner\.version v2\.8\.81/);
    expect(existsSync(staleRunnerPe.deliverablesDir)).toBe(false);

    // Missing agenthub-compat.json fails fast before creating deliverablesDir.
    const missingCompat = createStagingWorkspace({
      version: '2.11.7',
      omitAgenthubCompat: true,
      createDeliverablesDir: false,
    });
    expect(() =>
      archiveDeliverables({
        rootDir: missingCompat.rootDir,
        deliverablesDir: missingCompat.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: missingCompat.createWindowsZip,
      }),
    ).toThrow(/Missing agenthub-compat\.json/);
    expect(existsSync(missingCompat.deliverablesDir)).toBe(false);

    // Invalid runner.version in agenthub-compat.json fails fast before creating deliverablesDir.
    const invalidCompat = createStagingWorkspace({
      version: '2.11.7',
      pinnedRunnerVersion: 'invalid-version',
      embeddedRunnerVersion: '2.8.81',
      createDeliverablesDir: false,
    });
    expect(() =>
      archiveDeliverables({
        rootDir: invalidCompat.rootDir,
        deliverablesDir: invalidCompat.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: invalidCompat.createWindowsZip,
      }),
    ).toThrow(/Invalid agenthub-compat\.json runner\.version/);
    expect(existsSync(invalidCompat.deliverablesDir)).toBe(false);

    // Staged vendor/agenthub/target/release/agenthub-runner.exe SHA-256 mismatch is rejected even when versions match.
    const shaMismatch = createStagingWorkspace({
      version: '2.11.7',
      pinnedRunnerVersion: '2.8.81',
      embeddedRunnerContent: Buffer.from('agenthub-runner\x002.8.81\x00stale-bytes', 'utf8'),
      stagedRunnerContent: Buffer.from('agenthub-runner\x002.8.81\x00fresh-bytes', 'utf8'),
      createDeliverablesDir: false,
    });
    expect(() =>
      archiveDeliverables({
        rootDir: shaMismatch.rootDir,
        deliverablesDir: shaMismatch.deliverablesDir,
        windowsOnly: true,
        createWindowsZip: shaMismatch.createWindowsZip,
      }),
    ).toThrow(/Stale embedded runner.*does not match staged/);
    expect(existsSync(shaMismatch.deliverablesDir)).toBe(false);

    // Matching staged binary passes and writes both checksum manifest and latest.json.
    const matchingRunnerBytes = Buffer.from('agenthub-runner\x002.8.81\x00fresh-bytes', 'utf8');
    const shaMatch = createStagingWorkspace({
      version: '2.11.7',
      pinnedRunnerVersion: '2.8.81',
      embeddedRunnerContent: matchingRunnerBytes,
      stagedRunnerContent: matchingRunnerBytes,
    });
    const archived = archiveDeliverables({
      rootDir: shaMatch.rootDir,
      deliverablesDir: shaMatch.deliverablesDir,
      windowsOnly: true,
      createWindowsZip: shaMatch.createWindowsZip,
    });
    expect(existsSync(archived.checksumPath)).toBe(true);
    expect(existsSync(archived.latestPath)).toBe(true);
  });
});
