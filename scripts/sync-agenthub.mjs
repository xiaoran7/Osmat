#!/usr/bin/env node
// After importing a reviewed upstream revision, align both consumers and the source lock.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function sourceHash(directory) {
  const hash = createHash('sha256');
  function visit(folder) {
    for (const name of readdirSync(join(directory, folder)).sort()) {
      if (['node_modules', 'target', 'dist', '.git'].includes(name)) continue;
      const path = folder ? folder + '/' + name : name;
      const full = join(directory, path);
      if (statSync(full).isDirectory()) visit(path);
      else hash.update(path + '\0').update(createHash('sha256').update(readFileSync(full)).digest());
    }
  }
  visit('');
  return hash.digest('hex');
}

export function verifySources(root, revision) {
  const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
  const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
  const lockPath = join(root, 'agenthub-compat.json');
  const config = readJson(lockPath);
  const directory = join(root, 'vendor', 'agenthub');
  const core = readJson(join(directory, 'packages/remote-core/package.json'));
  const cargo = readFileSync(join(directory, 'Cargo.toml'), 'utf8');
  const version = cargo.match(/^version = "([^"]+)"/m)?.[1];
  if (!version || core.name !== config.remote_core_package || core.version !== version) {
    throw new Error('Runner and Remote Core must come from the same AgentHub version.');
  }
  const digest = sourceHash(directory);
  for (const app of ['web', 'server']) {
    const path = join(root, 'apps', app, 'package.json');
    const pkg = readJson(path);
    const deps = pkg.dependencies?.[core.name] ? pkg.dependencies : pkg.devDependencies;
    if (revision) {
      deps[core.name] = version;
      save(path, pkg);
    } else if (deps[core.name] !== version) throw new Error('Remote Core version mismatch in ' + app);
  }
  if (revision) {
    config.revision = revision;
    config.remote_core_version = config.runner.version = version;
    config.source_sha256 = digest;
    save(lockPath, config);
  } else if (config.source_sha256 !== digest || config.remote_core_version !== version || config.runner.version !== version) {
    throw new Error('AgentHub source lock mismatch. Review the changes before running npm run sync:agenthub.');
  }
  return config;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const revision = process.argv[2];
  if (!/^[a-f0-9]{40}$/.test(revision ?? '')) throw new Error('Usage: npm run sync:agenthub -- <upstream-commit>');
  verifySources(root, revision);
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const opts = { cwd: root, shell: process.platform === 'win32', windowsHide: true, stdio: 'inherit' };
  execFileSync(npm, ['install', '--no-audit', '--no-fund'], opts);
  execFileSync(npm, ['run', 'verify'], opts);
}
