#!/usr/bin/env node
/**
 * One-command AgentHub SSOT synchronization for Osmat (`npm run sync:agenthub`).
 *
 * Usage:
 *   npm run sync:agenthub                 # upgrade @xiaoran7/agenthub-remote-core to latest, sync runner & verify
 *   npm run sync:agenthub -- --version 2.8.55
 *   npm run sync:agenthub -- --version 2.8.79 --packed
 *   npm run sync:agenthub -- --skip-runner
 *   npm run sync:agenthub -- --skip-verify
 *
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const COMPAT_PATH = join(ROOT, 'agenthub-compat.json');
const WEB_PKG_PATH = join(ROOT, 'apps', 'web', 'package.json');
const SERVER_PKG_PATH = join(ROOT, 'apps', 'server', 'package.json');
const PKG_NAME = '@xiaoran7/agenthub-remote-core';
const NPM_CMD = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const argv = process.argv.slice(2);
let requestedVersion = '';
let skipRunner = false;
let skipVerify = false;
const packed = argv.includes('--packed');

for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--version' && argv[i + 1]) requestedVersion = argv[++i].trim();
  else if (a === '--skip-runner') skipRunner = true;
  else if (a === '--skip-verify') skipVerify = true;
}

function run(cmd, args) {
  execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32', windowsHide: true });
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function resolveTargetVersion() {
  const raw = requestedVersion
    ? requestedVersion.replace(/^v/, '')
    : execFileSync(NPM_CMD, ['view', PKG_NAME, 'version'], {
        cwd: ROOT,
        encoding: 'utf8',
        shell: process.platform === 'win32',
        windowsHide: true,
      }).trim();
  if (!raw || !SEMVER_RE.test(raw)) {
    throw new Error(`Invalid SemVer target version for ${PKG_NAME}: "${raw}"`);
  }
  return raw;
}

const targetVersion = resolveTargetVersion();
const archive = `vendor/agenthub-remote-core-${targetVersion}.tgz`;
if (packed && !existsSync(join(ROOT, archive))) throw new Error(`Missing npm pack archive: ${archive}`);
const spec = packed ? `file:../../${archive}` : targetVersion;
console.log(`[sync:agenthub] Target ${PKG_NAME}@${targetVersion}`);

for (const pkgPath of [WEB_PKG_PATH, SERVER_PKG_PATH]) {
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (pkg.dependencies?.[PKG_NAME]) pkg.dependencies[PKG_NAME] = spec;
  if (pkg.devDependencies?.[PKG_NAME]) pkg.devDependencies[PKG_NAME] = spec;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
}

const compat = existsSync(COMPAT_PATH)
  ? JSON.parse(readFileSync(COMPAT_PATH, 'utf8'))
  : { schema_version: 1, remote_core_package: PKG_NAME, protocol_version: 'v3', acp_schema_version: 1, runner: { version: targetVersion, artifacts: {} } };
compat.remote_core_version = targetVersion;
if (packed) compat.remote_core_archive = archive;
else delete compat.remote_core_archive;
writeFileSync(COMPAT_PATH, `${JSON.stringify(compat, null, 2)}\n`, 'utf8');

console.log('[sync:agenthub] Running npm install...');
run(NPM_CMD, ['install', '--no-audit', '--no-fund']);

if (!skipRunner) {
  console.log('[sync:agenthub] Checking/staging official agenthub-runner binary...');
  run(process.execPath, [join(ROOT, 'scripts', 'stage-agenthub-runner.mjs'), '--update-lock']);
}

if (!skipVerify) {
  console.log('[sync:agenthub] Running full verification suite...');
  run(NPM_CMD, ['run', 'verify']);
}

console.log(`[sync:agenthub] Completed alignment to ${PKG_NAME}@${targetVersion}.`);
