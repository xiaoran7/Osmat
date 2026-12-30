/**
 * Osmat Release SHA-256 Checksum Helpers (`scripts/release-checksums.mjs`).
 * Formats, parses, atomically writes, and verifies GNU coreutils SHA-256 manifests
 * (`Osmat-v<X.Y.Z>-SHA256.txt`) alongside `latest.json`.
 *
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const SEMVER_CORE_RE = /^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/;
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
export const RELEASE_ASSET_SUFFIXES = Object.freeze({
  windowsDesktop: 'windows-x64.zip',
  windowsDesktopApp: 'windows-x64-desktop.exe',
  windowsDriver: 'windows-x64-win-driver.exe',
  androidArm64: 'android-arm64-release.apk',
  androidX86_64: 'android-x86_64-release.apk',
});
const SAFE_ASSET_NAME_RE = /^[A-Za-z0-9._-]+$/;
const CHECKSUM_LINE_RE = /^([a-f0-9]{64})  ([A-Za-z0-9._-]+)$/;

export function checksumManifestName(version) {
  if (!SEMVER_CORE_RE.test(version)) {
    throw new Error(`Invalid release version "${version}". Expected X.Y.Z.`);
  }
  return `Osmat-v${version}-SHA256.txt`;
}

export function computeFileIntegrity(filePath) {
  if (!existsSync(filePath)) {
    throw new Error(`Missing release asset: ${filePath}`);
  }
  const size = statSync(filePath).size;
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`Invalid release asset size (${size}): ${filePath}`);
  }
  const sha256 = createHash('sha256').update(readFileSync(filePath)).digest('hex');
  return { size, sha256 };
}

export function formatChecksumManifest(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('Cannot format empty checksum manifest.');
  }
  const seen = new Set();
  const normalized = entries.map((entry) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error('Invalid checksum entry: expected object.');
    }
    const { file, sha256 } = entry;
    if (typeof file !== 'string' || !SAFE_ASSET_NAME_RE.test(file) || file === '.' || file === '..') {
      throw new Error(`Invalid checksum asset filename: "${file}".`);
    }
    if (typeof sha256 !== 'string' || !SHA256_HEX_RE.test(sha256)) {
      throw new Error(`Invalid SHA-256 digest for "${file}": expected 64-char lowercase hex.`);
    }
    if (seen.has(file)) {
      throw new Error(`Duplicate checksum asset filename: "${file}".`);
    }
    seen.add(file);
    return { file, sha256 };
  });

  normalized.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return `${normalized.map(({ file, sha256 }) => `${sha256}  ${file}`).join('\n')}\n`;
}

export function parseChecksumManifest(content) {
  if (typeof content !== 'string' || content.length === 0) {
    throw new Error('Invalid checksum manifest: file is empty.');
  }
  if (content.includes('\r')) {
    throw new Error('Invalid checksum manifest: expected LF line endings (CR found).');
  }
  const rawLines = content.endsWith('\n') ? content.slice(0, -1).split('\n') : content.split('\n');
  if (rawLines.length === 0 || (rawLines.length === 1 && rawLines[0] === '')) {
    throw new Error('Invalid checksum manifest: no checksum entries found.');
  }

  const seen = new Set();
  const entries = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const match = CHECKSUM_LINE_RE.exec(line);
    if (!match) {
      throw new Error(`Invalid checksum manifest line ${i + 1}: "${line}".`);
    }
    const [, sha256, file] = match;
    if (file === '.' || file === '..') {
      throw new Error(`Invalid checksum asset filename on line ${i + 1}: "${file}".`);
    }
    if (seen.has(file)) {
      throw new Error(`Duplicate checksum entry for "${file}" on line ${i + 1}.`);
    }
    seen.add(file);
    entries.push({ file, sha256 });
  }
  return entries;
}

export function writeChecksumManifestAtomic(deliverablesDir, manifest, expectedVersion) {
  const fileName = checksumManifestName(expectedVersion);
  const checksumPath = join(deliverablesDir, fileName);
  const content = formatChecksumManifest(Object.values(manifest.assets));
  const tmpPath = join(deliverablesDir, `.${fileName}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmpPath, content, 'utf8');
    renameSync(tmpPath, checksumPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }

  const onDisk = readFileSync(checksumPath, 'utf8');
  if (onDisk !== content) {
    throw new Error(`Verified ${fileName} content mismatch after atomic write.`);
  }
  parseChecksumManifest(onDisk);
  return checksumPath;
}

export function verifyReleaseChecksums(options = {}) {
  const rootDir = options.rootDir ?? process.cwd();
  const deliverablesDir = options.deliverablesDir ?? resolve(rootDir, '../../Deliverables/osmat');
  const version = options.version ?? JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8').replace(/^\uFEFF/, '')).version;
  if (!SEMVER_CORE_RE.test(version)) {
    throw new Error(`Invalid release version "${version}". Expected X.Y.Z.`);
  }

  const expectedTag = `v${version}`;
  const latestPath = join(deliverablesDir, 'latest.json');
  if (!existsSync(latestPath)) {
    throw new Error(`Missing latest.json: ${latestPath}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(latestPath, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid latest.json (${latestPath}): ${err.message}`);
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.version !== expectedTag) {
    throw new Error(`latest.json version mismatch: expected "${expectedTag}", got "${manifest?.version}".`);
  }
  if (!manifest.assets || typeof manifest.assets !== 'object' || Array.isArray(manifest.assets)) {
    throw new Error('Invalid latest.json: missing assets object.');
  }
  const manifestAssetEntries = Object.entries(manifest.assets);
  if (manifestAssetEntries.length === 0) {
    throw new Error('Invalid latest.json: assets object is empty.');
  }

  const fileName = checksumManifestName(version);
  const checksumPath = join(deliverablesDir, fileName);
  if (!existsSync(checksumPath)) {
    throw new Error(`Missing checksum manifest: ${checksumPath}`);
  }
  const parsedEntries = parseChecksumManifest(readFileSync(checksumPath, 'utf8'));

  const manifestByFile = new Map();
  for (const [target, asset] of manifestAssetEntries) {
    if (!Object.hasOwn(RELEASE_ASSET_SUFFIXES, target)) {
      throw new Error(`Unexpected asset target in latest.json: "${target}".`);
    }
    const expectedFile = `Osmat-${expectedTag}-${RELEASE_ASSET_SUFFIXES[target]}`;
    if (
      !asset ||
      typeof asset !== 'object' ||
      Array.isArray(asset) ||
      typeof asset.file !== 'string' ||
      !SAFE_ASSET_NAME_RE.test(asset.file) ||
      asset.file === '.' ||
      asset.file === '..' ||
      typeof asset.size !== 'number' ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0 ||
      typeof asset.sha256 !== 'string' ||
      !SHA256_HEX_RE.test(asset.sha256)
    ) {
      throw new Error(`Invalid asset entry in latest.json for "${target}".`);
    }
    if (asset.file !== expectedFile) {
      throw new Error(`Asset filename mismatch in latest.json for "${target}": expected "${expectedFile}", got "${asset.file}".`);
    }
    manifestByFile.set(asset.file, asset);
  }

  const checksumByFile = new Map(parsedEntries.map((entry) => [entry.file, entry.sha256]));
  for (const [file, asset] of manifestByFile) {
    const manifestHash = checksumByFile.get(file);
    if (!manifestHash) {
      throw new Error(`${fileName} is missing asset listed in latest.json: ${file}`);
    }
    if (manifestHash !== asset.sha256) {
      throw new Error(`SHA-256 mismatch between ${fileName} and latest.json for ${file}.`);
    }
  }
  for (const file of checksumByFile.keys()) {
    if (!manifestByFile.has(file)) {
      throw new Error(`${fileName} contains unexpected asset not listed in latest.json: ${file}`);
    }
  }

  for (const [file, asset] of manifestByFile) {
    const assetPath = join(deliverablesDir, file);
    const actual = computeFileIntegrity(assetPath);
    if (actual.size !== asset.size) {
      throw new Error(`Size mismatch on disk for ${file}: expected ${asset.size}, got ${actual.size}.`);
    }
    if (actual.sha256 !== asset.sha256) {
      throw new Error(`SHA-256 mismatch on disk for ${file}: expected ${asset.sha256}, got ${actual.sha256}.`);
    }
  }

  return { deliverablesDir, latestPath, checksumPath, version, entries: parsedEntries };
}

function readPinnedRunnerVersion(rootDir) {
  const compatPath = join(rootDir, 'agenthub-compat.json');
  if (!existsSync(compatPath)) {
    throw new Error(`Missing agenthub-compat.json: ${compatPath}`);
  }
  let config;
  try {
    config = JSON.parse(readFileSync(compatPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`Invalid agenthub-compat.json (${compatPath}): ${err.message}`);
  }
  const runnerVersion = config?.runner?.version;
  if (typeof runnerVersion !== 'string' || !SEMVER_CORE_RE.test(runnerVersion)) {
    throw new Error(`Invalid agenthub-compat.json runner.version "${runnerVersion}". Expected X.Y.Z.`);
  }
  return runnerVersion;
}

export function assertStagedRunnerFreshness(rootDir, runnerExePath, assertExecutableVersion) {
  const expectedRunnerVersion = readPinnedRunnerVersion(rootDir);
  assertExecutableVersion(runnerExePath, expectedRunnerVersion, {
    requirePeVersionInfo: false,
    versionSource: 'agenthub-compat.json runner.version',
  });
  const stagedSourcePath = join(rootDir, 'vendor/agenthub/target/release/agenthub-runner.exe');
  if (!existsSync(stagedSourcePath)) {
    return { expectedRunnerVersion, stagedVerified: false };
  }
  const staged = computeFileIntegrity(stagedSourcePath);
  const packaged = computeFileIntegrity(runnerExePath);
  if (packaged.sha256 !== staged.sha256) {
    throw new Error(
      `Stale embedded runner (${runnerExePath}): SHA-256 ${packaged.sha256} does not match staged ${stagedSourcePath} (${staged.sha256}). Re-run stage-agenthub-runner.mjs first.`,
    );
  }
  return { expectedRunnerVersion, stagedVerified: true };
}
