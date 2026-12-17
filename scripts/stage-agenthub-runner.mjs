#!/usr/bin/env node
/**
 * Stages and verifies the official Rust `agenthub-runner` binary into
 * `apps/desktop-win/src-tauri/binaries/` with `agenthub-compat.json` & manifest SHA-256 checks.
 *
 * Modes:
 *   node scripts/stage-agenthub-runner.mjs                 # stage binary & verify SHA-256 against agenthub-compat.json (read-only lock)
 *   node scripts/stage-agenthub-runner.mjs --update-lock   # stage binary & update agenthub-compat.json lockfile explicitly
 *   node scripts/stage-agenthub-runner.mjs --verify-only   # verify staged binary & package parity
 *
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET_DIR = join(ROOT, 'apps', 'desktop-win', 'src-tauri', 'binaries');
const BUNDLED_RUNNER_DIR = join(ROOT, 'apps', 'desktop-win', 'src-tauri', 'resources', 'runner');
const COMPAT_PATH = join(ROOT, 'agenthub-compat.json');
const WEB_PKG_PATH = join(ROOT, 'apps', 'web', 'package.json');
const SERVER_PKG_PATH = join(ROOT, 'apps', 'server', 'package.json');

const TRIPLE_KEY = process.platform === 'win32'
  ? (process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc')
  : process.platform === 'darwin'
    ? (process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin')
    : (process.arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu');
const TRIPLE_FILE = process.platform === 'win32' ? `${TRIPLE_KEY}.exe` : TRIPLE_KEY;
const DEST_PATH = join(TARGET_DIR, `agenthub-runner-${TRIPLE_FILE}`);
const OSMAT_BUNDLED_RUNNER_NAME = process.platform === 'win32' ? 'osmat-runner.exe' : 'osmat-runner';
const OSMAT_BUNDLED_RUNNER_PATH = join(BUNDLED_RUNNER_DIR, OSMAT_BUNDLED_RUNNER_NAME);

const args = new Set(process.argv.slice(2));
const verifyOnly = args.has('--verify-only');
const updateLock = args.has('--update-lock');

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function readJsonIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function findRunnerManifest() {
  const candidates = [
    process.env.OSMAT_AGENTHUB_MANIFEST,
    resolve(ROOT, '..', '..', 'Deliverables', 'AgentHub', 'agenthub-runner-manifest.json'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return readJsonIfExists(c);
  }
  return null;
}

function findDirectBinary() {
  const exe = process.platform === 'win32' ? 'agenthub-runner.exe' : 'agenthub-runner';
  const explicit = process.env.OSMAT_RUNNER_BIN || process.env.OSMAT_AGENTHUB_RUNNER_BIN;
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`Runner not found at ${explicit}`);
    return resolve(explicit);
  }
  const candidates = [
    DEST_PATH,
    join(homedir(), '.Osmat', 'runner', OSMAT_BUNDLED_RUNNER_NAME),
    join(homedir(), '.agenthub', exe),
    join(homedir(), 'Desktop', exe),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return resolve(c);
  }
  return null;
}

function findDeliverableZip() {
  if (process.platform !== 'win32') return null;
  const dir = resolve(ROOT, '..', '..', 'Deliverables', 'AgentHub');
  if (!existsSync(dir)) return null;
  const zips = readdirSync(dir)
    .filter((f) => /^agenthub-runner_.*windows-x64\.zip$/i.test(f))
    .sort()
    .reverse();
  return zips[0] ? join(dir, zips[0]) : null;
}

function verifyCompatContract() {
  const compat = readJsonIfExists(COMPAT_PATH);
  if (!compat) {
    console.error('[agenthub-compat] Missing agenthub-compat.json at repository root.');
    process.exit(1);
  }
  const webPkg = readJsonIfExists(WEB_PKG_PATH);
  const serverPkg = readJsonIfExists(SERVER_PKG_PATH);
  const checks = [
    [WEB_PKG_PATH, webPkg?.dependencies?.[compat.remote_core_package]],
    [SERVER_PKG_PATH, serverPkg?.devDependencies?.[compat.remote_core_package] ?? serverPkg?.dependencies?.[compat.remote_core_package]],
  ];
  const expected = compat.remote_core_archive ? `file:../../${compat.remote_core_archive}` : compat.remote_core_version;
  for (const [pkgPath, declaredSpec] of checks) {
    const manifest = join('node_modules', compat.remote_core_package, 'package.json');
    const installed = readJsonIfExists(join(dirname(pkgPath), manifest)) ?? readJsonIfExists(join(ROOT, manifest));
    if (declaredSpec !== expected || installed?.version !== compat.remote_core_version) {
      console.error(
        `[agenthub-compat] Version drift: ${pkgPath} declares ${compat.remote_core_package}@${declaredSpec}, installed ${installed?.version}, ` +
        `but agenthub-compat.json locks ${compat.remote_core_version}. Run "npm run sync:agenthub".`,
      );
      process.exit(1);
    }
  }

  const expectedSha = compat?.runner?.artifacts?.[TRIPLE_KEY]?.sha256;
  if (existsSync(DEST_PATH)) {
    if (!expectedSha || typeof expectedSha !== 'string' || !expectedSha.trim()) {
      console.error(
        `[agenthub-compat] Staged runner binary exists at ${DEST_PATH}, ` +
        `but expected sha256 for ${TRIPLE_KEY} is missing in agenthub-compat.json.\n` +
        'Run "node scripts/stage-agenthub-runner.mjs --update-lock" to lock its verified SHA-256.',
      );
      process.exit(1);
    }
    const actualSha = sha256File(DEST_PATH);
    if (actualSha.toLowerCase() !== String(expectedSha).trim().toLowerCase()) {
      console.error(
        `[agenthub-compat] Runner SHA-256 mismatch for ${TRIPLE_KEY}:\n` +
        `  expected: ${expectedSha}\n` +
        `  actual:   ${actualSha}\n` +
        'Run "node scripts/stage-agenthub-runner.mjs" to re-stage.',
      );
      process.exit(1);
    }
    if (existsSync(OSMAT_BUNDLED_RUNNER_PATH)) {
      const bundledSha = sha256File(OSMAT_BUNDLED_RUNNER_PATH);
      if (bundledSha.toLowerCase() !== String(expectedSha).trim().toLowerCase()) {
        console.error(
          `[agenthub-compat] Bundled osmat-runner SHA-256 mismatch at ${OSMAT_BUNDLED_RUNNER_PATH}:\n` +
          `  expected: ${expectedSha}\n` +
          `  actual:   ${bundledSha}\n` +
          'Run "node scripts/stage-agenthub-runner.mjs" to re-stage.',
        );
        process.exit(1);
      }
    }
    console.log(`[agenthub-compat] Verified ${compat.remote_core_package}@${compat.remote_core_version} + runner ${TRIPLE_KEY} SHA-256 OK.`);
  } else {
    console.log(`[agenthub-compat] Verified ${compat.remote_core_package}@${compat.remote_core_version} (runner binary not staged for ${TRIPLE_KEY}).`);
  }
}

if (verifyOnly) {
  verifyCompatContract();
  process.exit(0);
}

mkdirSync(TARGET_DIR, { recursive: true });
const manifest = findRunnerManifest();

let stagedFrom = null;
const directBin = findDirectBinary();
if (directBin) {
  if (resolve(directBin) !== resolve(DEST_PATH)) {
    copyFileSync(directBin, DEST_PATH);
  }
  stagedFrom = directBin;
} else {
  const zipPath = findDeliverableZip();
  if (zipPath) {
    const tmpDir = join(TARGET_DIR, '.extract-tmp');
    mkdirSync(tmpDir, { recursive: true });
    try {
      execFileSync('powershell', [
        '-NoProfile',
        '-Command',
        `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${tmpDir.replace(/'/g, "''")}' -Force`,
      ], { stdio: 'inherit', windowsHide: true });
      const extracted = join(tmpDir, 'agenthub-runner.exe');
      if (!existsSync(extracted)) {
        throw new Error(`Archive ${zipPath} did not contain agenthub-runner.exe`);
      }
      copyFileSync(extracted, DEST_PATH);
      stagedFrom = zipPath;
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

if (!stagedFrom) {
  console.error('[stage-runner] Could not locate agenthub-runner binary. Set OSMAT_AGENTHUB_RUNNER_BIN and retry.');
  process.exit(1);
}

const actualSha = sha256File(DEST_PATH);
const compat = readJsonIfExists(COMPAT_PATH);
const lockedSha = compat?.runner?.artifacts?.[TRIPLE_KEY]?.sha256;
const isHeadlessEmbedded =
  process.env.OSMAT_RUNNER_VARIANT === 'headless-embedded' ||
  compat?.runner?.variant === 'headless-embedded';
const manifestSha = manifest?.artifacts?.[TRIPLE_KEY]?.sha256;
if (
  !updateLock &&
  !isHeadlessEmbedded &&
  !process.env.OSMAT_RUNNER_BIN &&
  manifestSha &&
  actualSha.toLowerCase() !== String(manifestSha).toLowerCase()
) {
  console.error(
    `[stage-runner] Refusing runner binary: SHA-256 ${actualSha} does not match manifest ${manifestSha}.`,
  );
  process.exit(1);
}

if (!updateLock) {
  if (!lockedSha || typeof lockedSha !== 'string' || !lockedSha.trim()) {
    console.error(
      `[stage-runner] Refusing runner binary: expected sha256 for ${TRIPLE_KEY} is missing in agenthub-compat.json.\n` +
      'Run "node scripts/stage-agenthub-runner.mjs --update-lock" (or "npm run sync:agenthub").',
    );
    process.exit(1);
  }
  if (actualSha.toLowerCase() !== String(lockedSha).trim().toLowerCase()) {
    console.error(
      `[stage-runner] Refusing runner binary: SHA-256 ${actualSha} does not match locked ${lockedSha} in agenthub-compat.json.\n` +
      'If you intentionally upgraded agenthub-runner, run "node scripts/stage-agenthub-runner.mjs --update-lock" (or "npm run sync:agenthub").',
    );
    process.exit(1);
  }
}

if (updateLock && compat) {
  compat.runner = compat.runner ?? { version: manifest?.version ?? 'unknown', artifacts: {} };
  if (process.env.OSMAT_RUNNER_VERSION) {
    compat.runner.version = process.env.OSMAT_RUNNER_VERSION;
  } else if (manifest?.version && !isHeadlessEmbedded) {
    compat.runner.version = manifest.version;
  }
  if (process.env.OSMAT_RUNNER_VARIANT) {
    compat.runner.variant = process.env.OSMAT_RUNNER_VARIANT;
  }
  compat.runner.artifacts = compat.runner.artifacts ?? {};
  compat.runner.artifacts[TRIPLE_KEY] = { sha256: actualSha };
  writeFileSync(COMPAT_PATH, `${JSON.stringify(compat, null, 2)}\n`, 'utf8');
}

mkdirSync(BUNDLED_RUNNER_DIR, { recursive: true });
copyFileSync(DEST_PATH, OSMAT_BUNDLED_RUNNER_PATH);
const releaseRunnerDir = join(ROOT, 'apps', 'desktop-win', 'target', 'release', 'runner');
if (existsSync(dirname(releaseRunnerDir))) {
  mkdirSync(releaseRunnerDir, { recursive: true });
  copyFileSync(DEST_PATH, join(releaseRunnerDir, OSMAT_BUNDLED_RUNNER_NAME));
}

console.log(`[stage-runner] Staged ${stagedFrom} -> ${DEST_PATH}`);
console.log(`[stage-runner] Bundled osmat-runner -> ${OSMAT_BUNDLED_RUNNER_PATH}`);
console.log(`[stage-runner] SHA-256: ${actualSha}`);
