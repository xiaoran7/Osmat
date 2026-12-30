/**
 * Osmat Unified Release & Version-Alignment Orchestrator (`scripts/release-sync.mjs`).
 * Single-command entrypoint preventing version drift and stale-build releases across
 * Gitea, Cloud `osmat-hub`, Windows Desktop, and Android Dual-ABI APKs.
 *
 * Usage:
 *   Add --windows-only to --verify-all or --build-all for a local Windows release.
 *   node scripts/release-sync.mjs --bump <X.Y.Z>      Bump all monorepo version files (UTF-8 LF)
 *   node scripts/release-sync.mjs --check             Verify version sync & clean git/origin alignment
 *   node scripts/release-sync.mjs --verify-all        Run verify + real-browser viewport smoke + Android tests
 *   node scripts/release-sync.mjs --build-all         Sequentially build Windows + Android & archive Deliverables (requires VITE_OSMAT_RELEASE_BASE unless --allow-relative-release-base)
 *   node scripts/release-sync.mjs --verify-checksums  Verify Osmat-v<X.Y.Z>-SHA256.txt against latest.json and files on disk
 *
 * Author: Tanner
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import {
  RELEASE_ASSET_SUFFIXES,
  SEMVER_CORE_RE,
  SHA256_HEX_RE,
  assertStagedRunnerFreshness,
  checksumManifestName,
  computeFileIntegrity,
  verifyReleaseChecksums,
  writeChecksumManifestAtomic,
} from './release-checksums.mjs';
import { formatHubBundleVersionStamp } from './bundle-desktop-hub.mjs';

export { verifyReleaseChecksums };

const ROOT = process.cwd();
const args = process.argv.slice(2);
const windowsOnly = args.includes('--windows-only');

const ANDROID_ASSET_KEYS = ['androidArm64', 'androidX86_64'];

function run(cmd, cmdArgs, cwd = ROOT) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${cmdArgs.join(' ')}`);
  }
}

function readLf(rel, rootDir = ROOT) {
  return readFileSync(join(rootDir, rel), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

function writeLf(rel, content) {
  writeFileSync(join(ROOT, rel), content.replace(/\r\n/g, '\n'), 'utf8');
}

function bumpAllVersions(nextVersion) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(nextVersion);
  if (!m) throw new Error(`Invalid SemVer "${nextVersion}". Expected X.Y.Z.`);
  const [, majS, minS, patS] = m;
  const major = Number(majS);
  const minor = Number(minS);
  const patch = Number(patS);
  if (minor > 99) {
    throw new Error(`Minor ${minor} > 99 collides with Android versionCode formula (major*10000 + minor*100 + patch*10 + abi). Bump major instead.`);
  }
  if (patch > 9) {
    throw new Error(`Patch ${patch} > 9 collides with Android versionCode formula (major*10000 + minor*100 + patch*10 + abi). Bump minor instead.`);
  }
  const arm64Code = major * 10000 + minor * 100 + patch * 10;
  const x86Code = arm64Code + 1;

  const prevVersion = JSON.parse(readLf('package.json')).version;
  console.log(`[release-sync] Bumping monorepo ${prevVersion} -> ${nextVersion} (Android ${arm64Code}/${x86Code})`);

  const jsonFiles = [
    'package.json',
    'packages/protocol/package.json',
    'packages/harness/package.json',
    'packages/mobile-bridge/package.json',
    'packages/plugins/package.json',
    'apps/server/package.json',
    'apps/web/package.json',
    'apps/desktop-win/package.json',
    'apps/android-edge/package.json',
  ];
  for (const rel of [...jsonFiles, 'apps/desktop-win/src-tauri/tauri.conf.json']) {
    const parsed = JSON.parse(readLf(rel));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.version !== 'string') {
      throw new Error(`${rel}: expected top-level string "version" field.`);
    }
    parsed.version = nextVersion;
    writeLf(rel, `${JSON.stringify(parsed, null, 2)}\n`);
  }

  const lock = JSON.parse(readLf('package-lock.json'));
  lock.version = nextVersion;
  for (const rel of jsonFiles) {
    const workspace = rel === 'package.json' ? '' : dirname(rel);
    lock.packages[workspace].version = nextVersion;
  }
  writeLf('package-lock.json', `${JSON.stringify(lock, null, 2)}\n`);

  for (const cargoRel of [
    'apps/desktop-win/src-tauri/Cargo.toml',
    'apps/desktop-win/crates/osmat-runner/Cargo.toml',
    'apps/desktop-win/crates/win-driver/Cargo.toml',
  ]) {
    writeLf(cargoRel, readLf(cargoRel).replace(/^version = "\d+\.\d+\.\d+"/m, `version = "${nextVersion}"`));
  }

  writeLf(
    'apps/desktop-win/Cargo.lock',
    readLf('apps/desktop-win/Cargo.lock').replace(
      /(name = "osmat-(?:desktop|runner|win-driver)"\nversion = ")\d+\.\d+\.\d+(")/g,
      `$1${nextVersion}$2`,
    ),
  );

  let gradle = readLf('apps/android-edge/app/build.gradle.kts');
  gradle = gradle.replace(/versionName = "\d+\.\d+\.\d+"/, `versionName = "${nextVersion}"`);
  gradle = gradle.replace(/(defaultConfig\s*\{[\s\S]*?versionCode = )\d+/, `$1${arm64Code}`);
  gradle = gradle.replace(/(create\("arm64"\)\s*\{[\s\S]*?versionCode = )\d+/, `$1${arm64Code}`);
  gradle = gradle.replace(/(create\("x86_64"\)\s*\{[\s\S]*?versionCode = )\d+/, `$1${x86Code}`);
  writeLf('apps/android-edge/app/build.gradle.kts', gradle);

  writeLf(
    'apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/keepalive/LoopbackControlServer.kt',
    readLf('apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/keepalive/LoopbackControlServer.kt').replace(
      /const val SERVER_VERSION = "\d+\.\d+\.\d+"/,
      `const val SERVER_VERSION = "${nextVersion}"`,
    ),
  );

  writeLf(
    'packages/plugins/src/wire-client.ts',
    readLf('packages/plugins/src/wire-client.ts')
      .replace(/const OSMAT_WIRE_USER_AGENT = 'osmat\/\d+\.\d+\.\d+'/, `const OSMAT_WIRE_USER_AGENT = 'osmat/${nextVersion}'`)
      .replace(/Multi-Protocol SSE Wire Client \(`v\d+\.\d+\.\d+`\)/, `Multi-Protocol SSE Wire Client (\`v${nextVersion}\`)`),
  );
  writeLf(
    'packages/plugins/test/wire-client.test.ts',
    readLf('packages/plugins/test/wire-client.test.ts').replace(/'User-Agent': 'osmat\/\d+\.\d+\.\d+'/, `'User-Agent': 'osmat/${nextVersion}'`),
  );
  writeLf(
    'packages/plugins/src/agenthub-plugin.ts',
    readLf('packages/plugins/src/agenthub-plugin.ts').replace(/version: '\d+\.\d+\.\d+'/g, `version: '${nextVersion}'`),
  );
  writeLf(
    'packages/plugins/src/magpie-cloud-client.ts',
    readLf('packages/plugins/src/magpie-cloud-client.ts').replace(/'User-Agent': 'osmat-magpie-plugin\/\d+\.\d+\.\d+'/, `'User-Agent': 'osmat-magpie-plugin/${nextVersion}'`),
  );

  console.log(`[OK] Updated all version files to v${nextVersion}. Remember to add "## [${nextVersion}]" to CHANGELOG.md.`);
}

function checkAlignment() {
  run('node', ['scripts/check-version-sync.mjs']);
  const status = spawnSync('git', ['status', '--short'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  if (status) {
    throw new Error(`Working tree is not clean:\n${status}`);
  }
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  const remoteOut = spawnSync('git', ['ls-remote', 'origin', 'refs/heads/main'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  const remoteHead = remoteOut.split(/\s+/)[0] || '';
  if (!remoteHead || head !== remoteHead) {
    throw new Error(`HEAD (${head}) is not aligned with origin/main (${remoteHead}). Push or sync first.`);
  }
  console.log(`[OK] Git working tree clean and aligned with origin/main (${head.slice(0, 7)}).`);
}

function verifyAll() {
  run('npm', ['run', 'verify']);
  run('npm', ['run', 'smoke:viewport']);
  if (windowsOnly) return;
  const gradlew = process.platform === 'win32' ? '.\\gradlew.bat' : './gradlew';
  try {
    run(gradlew, [':app:testArm64DebugUnitTest', '--no-daemon'], join(ROOT, 'apps/android-edge'));
  } finally {
    spawnSync(gradlew, ['--stop'], { cwd: join(ROOT, 'apps/android-edge'), stdio: 'inherit', shell: process.platform === 'win32' });
  }
}

function isVersionBoundaryByte(byte) {
  return (byte >= 0x30 && byte <= 0x39) || byte === 0x2e;
}

function bufferContainsVersionUtf8(buf, version) {
  const needle = Buffer.from(version, 'utf8');
  let offset = 0;
  while ((offset = buf.indexOf(needle, offset)) !== -1) {
    const beforeOk = offset === 0 || !isVersionBoundaryByte(buf[offset - 1]);
    const afterIdx = offset + needle.length;
    const afterOk = afterIdx >= buf.length || !isVersionBoundaryByte(buf[afterIdx]);
    if (beforeOk && afterOk) return true;
    offset += 1;
  }
  return false;
}

function bufferContainsVersionUtf16Le(buf, version) {
  const needle = Buffer.from(version, 'utf16le');
  let offset = 0;
  while ((offset = buf.indexOf(needle, offset)) !== -1) {
    const beforeCode = offset >= 2 ? buf.readUInt16LE(offset - 2) : 0;
    const afterIdx = offset + needle.length;
    const afterCode = afterIdx + 2 <= buf.length ? buf.readUInt16LE(afterIdx) : 0;
    const beforeOk = offset < 2 || !isVersionBoundaryByte(beforeCode);
    const afterOk = afterIdx + 2 > buf.length || !isVersionBoundaryByte(afterCode);
    if (beforeOk && afterOk) return true;
    offset += 2;
  }
  return false;
}

function readZipEntry(zipPath, targetName) {
  const buf = readFileSync(zipPath);
  if (buf.length < 22) {
    throw new Error(`Invalid APK archive (too small): ${zipPath}`);
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error(`Invalid APK archive (missing ZIP EOCD): ${zipPath}`);
  }
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buf.length) {
    throw new Error(`Invalid APK archive (corrupt central directory): ${zipPath}`);
  }
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  while (pos + 46 <= cdEnd) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const entryName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (entryName !== targetName) continue;

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid APK archive (corrupt local header for ${targetName}): ${zipPath}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > buf.length) {
      throw new Error(`Invalid APK archive (truncated entry ${targetName}): ${zipPath}`);
    }
    const raw = buf.subarray(dataStart, dataStart + compSize);
    if (method === 0) return raw;
    if (method === 8) return inflateRawSync(raw);
    throw new Error(`Unsupported ZIP compression method ${method} for ${targetName} in ${zipPath}`);
  }
  throw new Error(`Missing ${targetName} inside APK archive: ${zipPath}`);
}

export function assertHubBundleVersion(hubPath, expectedVersion) {
  if (!existsSync(hubPath) || statSync(hubPath).size <= 0) {
    throw new Error(`Missing desktop hub bundle: ${hubPath}`);
  }
  const content = readFileSync(hubPath, 'utf8');
  const expectedStamp = formatHubBundleVersionStamp(expectedVersion);
  const firstLine = content.split('\n', 1)[0]?.replace(/\r$/, '') ?? '';
  if (firstLine !== expectedStamp) {
    throw new Error(
      `Stale desktop hub bundle (${hubPath}): missing anchored version stamp "${expectedStamp}". Rebuild desktop hub first.`,
    );
  }
}

function extractPeVersionInfoStrings(buf) {
  const found = [];
  for (const key of ['FileVersion', 'ProductVersion']) {
    const keyBuf = Buffer.from(`${key}\0`, 'utf16le');
    let offset = 6;
    while ((offset = buf.indexOf(keyBuf, offset)) !== -1) {
      const structStart = offset - 6;
      const wLength = buf.readUInt16LE(structStart);
      const wValueLength = buf.readUInt16LE(structStart + 2);
      const wType = buf.readUInt16LE(structStart + 4);
      let valStart = offset + keyBuf.length;
      if (valStart + 2 <= buf.length && buf.readUInt16LE(valStart) === 0) {
        valStart += 2;
      }
      const structEnd = Math.min(buf.length, structStart + wLength);
      if (wType === 1 && wValueLength > 0 && wValueLength <= 64 && wLength >= valStart - structStart + 2 && valStart < structEnd) {
        let valEnd = valStart;
        while (valEnd + 2 <= structEnd && buf.readUInt16LE(valEnd) !== 0) {
          valEnd += 2;
        }
        if (valEnd > valStart) {
          const value = buf.subarray(valStart, valEnd).toString('utf16le').trim();
          if (value) found.push({ key, value });
        }
      }
      offset += 2;
    }
  }
  return found;
}

export function assertWindowsExecutableVersion(exePath, expectedVersion, options = {}) {
  if (!existsSync(exePath) || statSync(exePath).size <= 0) {
    throw new Error(`Missing Windows executable: ${exePath}`);
  }
  const versionSource = options.versionSource ?? 'package.json';
  const buf = readFileSync(exePath);
  const peVersions = extractPeVersionInfoStrings(buf);
  if (peVersions.length > 0) {
    const expectedQuad = `${expectedVersion}.0`;
    for (const { key, value } of peVersions) {
      if (value !== expectedVersion && value !== expectedQuad) {
        throw new Error(
          `Stale Windows executable (${exePath}): PE ${key} "${value}" does not match ${versionSource} v${expectedVersion}. Rebuild Windows desktop release first.`,
        );
      }
    }
    return;
  }
  if (options.requirePeVersionInfo) {
    throw new Error(
      `Stale Windows executable (${exePath}): missing PE VS_VERSIONINFO FileVersion/ProductVersion for v${expectedVersion}. Rebuild Windows desktop release first.`,
    );
  }
  if (!bufferContainsVersionUtf8(buf, expectedVersion) && !bufferContainsVersionUtf16Le(buf, expectedVersion)) {
    throw new Error(
      `Stale Windows executable (${exePath}): embedded version does not match ${versionSource} v${expectedVersion}. Rebuild Windows desktop release first.`,
    );
  }
}

function assertApkVersion(apkPath, expectedVersion) {
  if (!existsSync(apkPath) || statSync(apkPath).size <= 0) {
    throw new Error(`Missing Android APK output: ${apkPath}`);
  }
  const manifestBuf = readZipEntry(apkPath, 'AndroidManifest.xml');
  if (!bufferContainsVersionUtf8(manifestBuf, expectedVersion) && !bufferContainsVersionUtf16Le(manifestBuf, expectedVersion)) {
    throw new Error(
      `Stale Android APK (${apkPath}): embedded AndroidManifest.xml version does not match package.json v${expectedVersion}. Rebuild Android release APKs first.`,
    );
  }
}

function validateReleaseManifest(manifest, expectedVersion, requiredTargets = ['windowsDesktop']) {
  if (!SEMVER_CORE_RE.test(expectedVersion)) {
    throw new Error(`Invalid release version "${expectedVersion}". Expected X.Y.Z.`);
  }
  const expectedTag = `v${expectedVersion}`;
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Invalid latest.json manifest: expected object.');
  }
  if (manifest.version !== expectedTag) {
    throw new Error(`Invalid latest.json version: expected "${expectedTag}", got "${manifest.version}".`);
  }
  if (!manifest.assets || typeof manifest.assets !== 'object' || Array.isArray(manifest.assets)) {
    throw new Error('Invalid latest.json assets: expected object.');
  }
  for (const key of Object.keys(manifest.assets)) {
    if (!Object.hasOwn(RELEASE_ASSET_SUFFIXES, key)) {
      throw new Error(`Unexpected asset key in latest.json: "${key}".`);
    }
  }
  for (const target of requiredTargets) {
    if (!(target in manifest.assets)) {
      throw new Error(`Missing required asset "${target}" in latest.json.`);
    }
  }
  for (const [target, asset] of Object.entries(manifest.assets)) {
    const expectedFile = `Osmat-${expectedTag}-${RELEASE_ASSET_SUFFIXES[target]}`;
    if (
      !asset ||
      typeof asset !== 'object' ||
      Array.isArray(asset) ||
      asset.file !== expectedFile ||
      typeof asset.size !== 'number' ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0 ||
      typeof asset.sha256 !== 'string' ||
      !SHA256_HEX_RE.test(asset.sha256)
    ) {
      throw new Error(`Invalid latest.json asset entry for "${target}".`);
    }
  }
}

function resolveWindowsOnlyAndroidAssets(deliverablesDir, version) {
  const tag = `v${version}`;
  const latestPath = join(deliverablesDir, 'latest.json');
  const preserved = {};
  let existingSameVersionAssets = null;

  if (existsSync(latestPath)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(latestPath, 'utf8'));
    } catch (err) {
      throw new Error(`Existing ${latestPath} is not valid JSON: ${err.message}`);
    }
    if (parsed && typeof parsed === 'object' && parsed.version === tag && parsed.assets && typeof parsed.assets === 'object') {
      existingSameVersionAssets = parsed.assets;
    }
  }

  for (const target of ANDROID_ASSET_KEYS) {
    const expectedFile = `Osmat-${tag}-${RELEASE_ASSET_SUFFIXES[target]}`;
    const diskPath = join(deliverablesDir, expectedFile);
    const existingEntry = existingSameVersionAssets?.[target];

    if (existingEntry !== undefined) {
      if (!existsSync(diskPath)) {
        throw new Error(
          `Cannot archive --windows-only for ${tag}: existing latest.json references missing Android asset ${expectedFile}.`,
        );
      }
      assertApkVersion(diskPath, version);
      const actual = computeFileIntegrity(diskPath);
      if (
        !existingEntry ||
        typeof existingEntry !== 'object' ||
        existingEntry.file !== expectedFile ||
        existingEntry.size !== actual.size ||
        String(existingEntry.sha256).toLowerCase() !== actual.sha256
      ) {
        throw new Error(
          `Cannot archive --windows-only for ${tag}: existing latest.json entry for ${expectedFile} does not match file on disk.`,
        );
      }
      preserved[target] = { file: expectedFile, size: actual.size, sha256: actual.sha256 };
    } else if (existsSync(diskPath)) {
      assertApkVersion(diskPath, version);
      const actual = computeFileIntegrity(diskPath);
      preserved[target] = { file: expectedFile, size: actual.size, sha256: actual.sha256 };
    }
  }

  return preserved;
}

function writeLatestManifestAtomic(deliverablesDir, manifest, expectedVersion, requiredTargets) {
  validateReleaseManifest(manifest, expectedVersion, requiredTargets);
  const latestPath = join(deliverablesDir, 'latest.json');
  const tmpPath = join(deliverablesDir, `.latest.json.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, latestPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }

  const verified = JSON.parse(readFileSync(latestPath, 'utf8'));
  validateReleaseManifest(verified, expectedVersion, requiredTargets);
  for (const asset of Object.values(verified.assets)) {
    const assetPath = join(deliverablesDir, asset.file);
    if (!existsSync(assetPath) || statSync(assetPath).size !== asset.size) {
      throw new Error(`Verified latest.json references missing or size-mismatched file: ${asset.file}`);
    }
  }
  return latestPath;
}

const WINDOWS_ZIP_REQUIRED_FILES = [
  'osmat-desktop.exe', 'osmat-runner-native.exe', 'osmat-win-driver.exe', 'icon.ico',
  'hub/osmat-hub.mjs', 'hub/osmat-control.mjs', 'hub/quickjs.wasm', 'hub/node.exe', 'hub/NODE-LICENSE.txt',
  'runner/osmat-runner.exe', 'runner/AGENTHUB-LICENSE.txt',
];
const WINDOWS_ZIP_PLAYWRIGHT_DIR = 'hub/node_modules/playwright-core';

function hasNonEmptyFile(dirPath) {
  if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) return false;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = join(dirPath, entry.name);
    if (entry.isFile() && statSync(fullPath).size > 0) return true;
    if (entry.isDirectory() && hasNonEmptyFile(fullPath)) return true;
  }
  return false;
}

function createDefaultWindowsZip(rootDir, winDir, zipPath) {
  const archiveFiles = WINDOWS_ZIP_REQUIRED_FILES.map(name => {
    const path = join(winDir, 'target/release', name).replaceAll("'", "''");
    return `@('${path}','${name}')`;
  });
  const psZip = [
    "$ErrorActionPreference = 'Stop';",
    `$release = '${join(winDir, 'target/release').replaceAll("'", "''")}';`,
    'Add-Type -AssemblyName System.IO.Compression;',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
    `$z = [System.IO.Compression.ZipFile]::Open('${zipPath.replaceAll("'", "''")}', [System.IO.Compression.ZipArchiveMode]::Create);`,
    'try {',
    `  @(${archiveFiles.join(',')}) | ForEach-Object { [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($z, $_[0], $_[1], [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null }`,
    `  Get-ChildItem -LiteralPath (Join-Path $release '${WINDOWS_ZIP_PLAYWRIGHT_DIR}') -File -Recurse | ForEach-Object {`,
    "    $name = $_.FullName.Substring($release.Length + 1).Replace('\\', '/');",
    "    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($z, $_.FullName, $name) | Out-Null",
    "  }",
    '} finally { $z.Dispose() }',
  ].join('\n');
  const enc = Buffer.from(psZip, 'utf16le').toString('base64');
  const zipRes = spawnSync('powershell.exe', ['-NoProfile', '-EncodedCommand', enc], {
    cwd: rootDir,
    stdio: 'inherit',
    shell: false,
  });
  if (zipRes.status !== 0) throw new Error(`PowerShell zip packaging failed (${zipRes.status})`);
}

export function archiveDeliverables(options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const isWindowsOnly = options.windowsOnly ?? windowsOnly;
  const version = JSON.parse(readLf('package.json', rootDir)).version;
  if (!SEMVER_CORE_RE.test(version)) {
    throw new Error(`Invalid package.json version "${version}". Expected X.Y.Z.`);
  }
  const winDir = join(rootDir, 'apps/desktop-win');
  const releaseDir = join(winDir, 'target/release');
  const androidDir = join(rootDir, 'apps/android-edge');
  const deliverablesDir = options.deliverablesDir ?? resolve(rootDir, '../../Deliverables/osmat');

  const androidFiles = [
    ['androidArm64', join(androidDir, 'app/build/outputs/apk/arm64/release/app-arm64-release.apk'), `Osmat-v${version}-${RELEASE_ASSET_SUFFIXES.androidArm64}`],
    ['androidX86_64', join(androidDir, 'app/build/outputs/apk/x86_64/release/app-x86_64-release.apk'), `Osmat-v${version}-${RELEASE_ASSET_SUFFIXES.androidX86_64}`],
  ];
  const copied = [
    ...(isWindowsOnly ? [] : androidFiles.map(([, src, dstName]) => [src, dstName])),
    [join(releaseDir, 'osmat-desktop.exe'), `Osmat-v${version}-${RELEASE_ASSET_SUFFIXES.windowsDesktopApp}`],
    [join(releaseDir, 'osmat-win-driver.exe'), `Osmat-v${version}-${RELEASE_ASSET_SUFFIXES.windowsDriver}`],
  ];

  // Validate embedded version freshness and required inputs BEFORE creating dirs, copying, or deleting anything.
  assertHubBundleVersion(join(releaseDir, 'hub/osmat-hub.mjs'), version);
  assertHubBundleVersion(join(releaseDir, 'hub/osmat-control.mjs'), version);
  assertWindowsExecutableVersion(join(releaseDir, 'osmat-desktop.exe'), version, { requirePeVersionInfo: true });
  assertWindowsExecutableVersion(join(releaseDir, 'osmat-win-driver.exe'), version, { requirePeVersionInfo: false });
  assertWindowsExecutableVersion(join(releaseDir, 'osmat-runner-native.exe'), version, { requirePeVersionInfo: false });
  for (const rel of WINDOWS_ZIP_REQUIRED_FILES) {
    const zipInputPath = join(releaseDir, rel);
    if (!existsSync(zipInputPath) || !statSync(zipInputPath).isFile() || statSync(zipInputPath).size <= 0) {
      throw new Error(`Missing Windows ZIP input: ${zipInputPath}`);
    }
  }
  assertStagedRunnerFreshness(rootDir, join(releaseDir, 'runner/osmat-runner.exe'), assertWindowsExecutableVersion);
  const playwrightDir = join(releaseDir, WINDOWS_ZIP_PLAYWRIGHT_DIR);
  if (!hasNonEmptyFile(playwrightDir)) {
    throw new Error(`Missing Windows ZIP input directory or files: ${playwrightDir}`);
  }
  if (!isWindowsOnly) {
    for (const [, apkPath] of androidFiles) {
      assertApkVersion(apkPath, version);
    }
  }
  for (const [src] of copied) {
    if (!existsSync(src) || statSync(src).size <= 0) throw new Error(`Missing build output: ${src}`);
  }
  const preservedAndroidAssets = isWindowsOnly
    ? resolveWindowsOnlyAndroidAssets(deliverablesDir, version)
    : {};

  mkdirSync(deliverablesDir, { recursive: true });
  const zipName = `Osmat-v${version}-${RELEASE_ASSET_SUFFIXES.windowsDesktop}`;
  const zipPath = join(deliverablesDir, zipName);
  const zipBuilder = options.createWindowsZip ?? createDefaultWindowsZip;
  const stageSuffix = `.${process.pid}.${Date.now()}.tmp`;
  const zipTmpPath = join(deliverablesDir, `.${zipName}${stageSuffix}`);
  const stagedCopies = copied.map(([src, dstName]) => ({
    src,
    dstName,
    tmpPath: join(deliverablesDir, `.${dstName}${stageSuffix}`),
    finalPath: join(deliverablesDir, dstName),
  }));

  try {
    zipBuilder(rootDir, winDir, zipTmpPath);
    if (!existsSync(zipTmpPath) || statSync(zipTmpPath).size <= 0) {
      throw new Error(`Deliverable verification failed: ${zipName}`);
    }
    for (const item of stagedCopies) {
      copyFileSync(item.src, item.tmpPath);
      if (!existsSync(item.tmpPath) || statSync(item.tmpPath).size <= 0) {
        throw new Error(`Deliverable verification failed: ${item.dstName}`);
      }
    }
    renameSync(zipTmpPath, zipPath);
    for (const item of stagedCopies) {
      renameSync(item.tmpPath, item.finalPath);
    }
  } catch (err) {
    rmSync(zipTmpPath, { force: true });
    for (const item of stagedCopies) {
      rmSync(item.tmpPath, { force: true });
    }
    throw err;
  }

  const keepSet = new Set([...copied.map(([, n]) => n), zipName]);
  for (const name of keepSet) {
    const p = join(deliverablesDir, name);
    if (!existsSync(p) || statSync(p).size <= 0) throw new Error(`Deliverable verification failed: ${name}`);
  }

  const assets = {
    windowsDesktop: {
      file: zipName,
      ...computeFileIntegrity(zipPath),
    },
  };
  if (isWindowsOnly) {
    Object.assign(assets, preservedAndroidAssets);
  } else {
    for (const [target, , dstName] of androidFiles) {
      assets[target] = {
        file: dstName,
        ...computeFileIntegrity(join(deliverablesDir, dstName)),
      };
    }
  }

  const requiredTargets = isWindowsOnly
    ? ['windowsDesktop', ...Object.keys(preservedAndroidAssets)]
    : ['windowsDesktop', ...ANDROID_ASSET_KEYS];
  const manifest = { version: `v${version}`, assets };
  validateReleaseManifest(manifest, version, requiredTargets);
  const checksumPath = writeChecksumManifestAtomic(deliverablesDir, manifest, version);
  const latestPath = writeLatestManifestAtomic(deliverablesDir, manifest, version, requiredTargets);
  keepSet.add(checksumManifestName(version));

  // Clean older Osmat-v* files ONLY after latest.json and SHA256 manifest are atomically written and verified on disk.
  for (const existing of readdirSync(deliverablesDir)) {
    if (isWindowsOnly && !/^Osmat-v\d+\.\d+\.\d+-(?:windows-x64(?:-desktop\.exe|-win-driver\.exe|\.zip)|SHA256\.txt)$/.test(existing)) continue;
    if (/^Osmat-v\d+\.\d+\.\d+-/.test(existing) && !keepSet.has(existing)) {
      rmSync(join(deliverablesDir, existing), { force: true });
    }
  }
  console.log(`[OK] Archived ${keepSet.size} verified v${version} deliverables and wrote ${latestPath} and ${checksumPath}.`);
  return { deliverablesDir, latestPath, checksumPath, manifest };
}

function parseEnvValue(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    let end = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (quote === '"' && trimmed[i] === '\\') {
        i += 1;
        continue;
      }
      if (trimmed[i] === quote) {
        end = i;
        break;
      }
    }
    if (end !== -1) {
      const rest = trimmed.slice(end + 1).trim();
      if (!rest || rest.startsWith('#')) {
        return trimmed.slice(1, end).trim();
      }
    }
    return trimmed;
  }
  const commentIdx = trimmed.indexOf('#');
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

export function readConfiguredReleaseBase(options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const env = options.env ?? process.env;
  if (env.VITE_OSMAT_RELEASE_BASE !== undefined) {
    return { value: env.VITE_OSMAT_RELEASE_BASE.trim(), source: 'env' };
  }
  for (const name of ['.env.production.local', '.env.local', '.env.production', '.env']) {
    const rel = `apps/web/${name}`;
    if (!existsSync(join(rootDir, rel))) continue;
    let found = null;
    for (const rawLine of readLf(rel, rootDir).split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^(?:export\s+)?VITE_OSMAT_RELEASE_BASE\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      found = parseEnvValue(m[1]);
    }
    if (found !== null) return { value: found, source: rel };
  }
  return { value: '', source: '' };
}

export function assertClientReleaseBaseConfigured(options = {}) {
  const allowRelative = options.allowRelative ?? args.includes('--allow-relative-release-base');
  const { value, source } = readConfiguredReleaseBase(options);
  if (!value) {
    if (allowRelative) {
      console.warn('[WARN] VITE_OSMAT_RELEASE_BASE is unset; standalone clients will use /releases/osmat/.');
      return '';
    }
    throw new Error(
      'Missing VITE_OSMAT_RELEASE_BASE (set env var or apps/web/.env.local before --build-all; pass --allow-relative-release-base to keep /releases/osmat/).',
    );
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid VITE_OSMAT_RELEASE_BASE from ${source}: ${value}`);
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error(`Invalid VITE_OSMAT_RELEASE_BASE from ${source}: must be https:// without credentials, query, or hash.`);
  }
  const normalized = `${url.href.replace(/\/+$/, '')}/`;
  console.log(`[release-sync] Client release base (${source}): ${normalized}`);
  return normalized;
}

function buildAllAndArchive() {
  assertClientReleaseBaseConfigured();
  const winDir = join(ROOT, 'apps/desktop-win');
  const androidDir = join(ROOT, 'apps/android-edge');

  // Sequential build (respects 15.3G RAM limit: never overlap Rust & Gradle)
  run('cargo', ['build', '--release', '--manifest-path', 'Cargo.toml', '-p', 'osmat-runner'], winDir);
  run('npm', ['run', 'build:host'], winDir);
  if (windowsOnly) return archiveDeliverables();

  const gradlew = process.platform === 'win32' ? '.\\gradlew.bat' : './gradlew';
  try {
    run(gradlew, [':app:assembleArm64Release', ':app:assembleX86_64Release', '--no-daemon'], androidDir);
  } finally {
    spawnSync(gradlew, ['--stop'], { cwd: androidDir, stdio: 'inherit', shell: process.platform === 'win32' });
  }
  archiveDeliverables();
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const bumpIdx = args.indexOf('--bump');
    if (bumpIdx >= 0) {
      if (!args[bumpIdx + 1]) throw new Error('Missing SemVer after --bump');
      bumpAllVersions(args[bumpIdx + 1]);
    }
    if (args.includes('--check')) checkAlignment();
    if (args.includes('--verify-all')) verifyAll();
    if (args.includes('--build-all')) buildAllAndArchive();
    if (args.includes('--archive-only')) archiveDeliverables();
    if (args.includes('--verify-checksums')) {
      const { checksumPath, entries } = verifyReleaseChecksums({ rootDir: ROOT });
      console.log(`[OK] Verified ${entries.length} release checksums in ${checksumPath}.`);
    }
    if (args.length === 0) {
      console.log('Usage: node scripts/release-sync.mjs [--bump X.Y.Z] [--check] [--verify-all] [--build-all [--allow-relative-release-base]] [--archive-only] [--verify-checksums]');
    }
  } catch (err) {
    console.error(`[FAIL] release-sync: ${err.message}`);
    process.exit(1);
  }
}
