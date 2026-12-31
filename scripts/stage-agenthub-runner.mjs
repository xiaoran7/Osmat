#!/usr/bin/env node
// Build the embedded workstation from the same reviewed source tree as Remote Core.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifySources } from './sync-agenthub.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'vendor', 'agenthub');
const desktop = join(root, 'apps', 'desktop-win');
const config = verifySources(root);
const installed = join(root, 'node_modules', config.remote_core_package);
if (realpathSync(installed) !== realpathSync(join(source, 'packages', 'remote-core'))) {
  throw new Error('Remote Core must resolve to the Osmat workspace. Run npm ci.');
}
if (process.argv.includes('--verify-only')) {
  console.log('[osmat] Verified Remote Core and Runner sources', config.remote_core_version);
  process.exit(0);
}

const target = join(source, 'target');
const extension = process.platform === 'win32' ? '.exe' : '';
execFileSync('cargo', [
  'build', '--manifest-path', join(source, 'Cargo.toml'), '--locked', '--release',
  '--no-default-features', '--bin', 'agenthub-runner', '--target-dir', target,
], {
  cwd: root, windowsHide: true, stdio: 'inherit',
  env: { ...process.env, OSMAT_RUNNER_ICON: join(desktop, 'src-tauri', 'icons', 'icon.ico') },
});

const binary = join(target, 'release', 'agenthub-runner' + extension);
if (process.platform === 'win32') {
  const sdk = process.env.WindowsSdkDir || join(process.env['ProgramFiles(x86)'], 'Windows Kits', '10');
  const bin = join(sdk, 'bin');
  const arch = process.arch === 'ia32' ? 'x86' : process.arch;
  const tool = readdirSync(bin)
    .filter(version => /^\d+(\.\d+){3}$/.test(version))
    .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }))
    .map(version => join(bin, version, arch, 'mt.exe'))
    .find(existsSync);
  if (!tool) throw new Error(`Windows SDK manifest tool not found in ${bin}`);
  execFileSync(tool, [
    '-nologo', '-manifest', join(source, 'crates/runner/resources/app.manifest'),
    join(desktop, 'runner-heap.manifest'), `-outputresource:${binary};#1`,
  ], { windowsHide: true, stdio: 'inherit' });
}
const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const digest = sha256(binary);
for (const directory of ['src-tauri/resources/runner', 'target/release/runner']) {
  const destination = join(desktop, directory, 'osmat-runner' + extension);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(join(source, 'LICENSE'), join(desktop, directory, 'AGENTHUB-LICENSE.txt'));
  if (!existsSync(destination) || sha256(destination) !== digest) copyFileSync(binary, destination);
  if (sha256(destination) !== digest) throw new Error('Runner staging failed: ' + directory);
}
console.log('[osmat] Embedded Runner SHA-256', digest);
