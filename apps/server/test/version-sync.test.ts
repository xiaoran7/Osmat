import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const CHECK_SCRIPT = join(REPO_ROOT, 'scripts/check-version-sync.mjs');
const RELEASE_SCRIPT = join(REPO_ROOT, 'scripts/release-sync.mjs');

const FIXTURE_FILES = [
  'package.json',
  'package-lock.json',
  'packages/protocol/package.json',
  'packages/harness/package.json',
  'packages/mobile-bridge/package.json',
  'packages/plugins/package.json',
  'apps/server/package.json',
  'apps/web/package.json',
  'apps/desktop-win/package.json',
  'apps/android-edge/package.json',
  'apps/desktop-win/src-tauri/tauri.conf.json',
  'apps/desktop-win/src-tauri/Cargo.toml',
  'apps/desktop-win/crates/osmat-runner/Cargo.toml',
  'apps/desktop-win/crates/win-driver/Cargo.toml',
  'apps/desktop-win/Cargo.lock',
  'apps/android-edge/app/build.gradle.kts',
  'apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/keepalive/LoopbackControlServer.kt',
  'packages/plugins/src/wire-client.ts',
  'packages/plugins/test/wire-client.test.ts',
  'packages/plugins/src/agenthub-plugin.ts',
  'packages/plugins/src/magpie-cloud-client.ts',
  'apps/web/src/lib/clientRelease.ts',
  'CHANGELOG.md',
];

const tempDirs: string[] = [];

function createFixtureWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-version-sync-'));
  tempDirs.push(dir);
  for (const rel of FIXTURE_FILES) {
    const dst = join(dir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(join(REPO_ROOT, rel), dst);
  }
  return dir;
}

function runScript(scriptPath: string, args: string[], cwd: string) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('version sync gate and release script validation', () => {
  it('passes check-version-sync.mjs on an aligned fixture workspace', () => {
    const dir = createFixtureWorkspace();
    const res = runScript(CHECK_SCRIPT, [], dir);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/^\[OK\] All monorepo versions aligned at v\d+\.\d+\.\d+ \(Android arm64=\d+, x86_64=\d+\)\./);
  });

  it('fails check-version-sync.mjs when Cargo.lock crate version drifts or a crate block is missing', () => {
    const dir = createFixtureWorkspace();
    const lockPath = join(dir, 'apps/desktop-win/Cargo.lock');
    const original = readFileSync(lockPath, 'utf8');

    const drifted = original.replace(
      /(name = "osmat-runner"\r?\nversion = ")[^"]+(")/,
      '$10.0.1$2',
    );
    expect(drifted).not.toBe(original);
    writeFileSync(lockPath, drifted, 'utf8');

    const driftRes = runScript(CHECK_SCRIPT, [], dir);
    expect(driftRes.status).toBe(1);
    expect(driftRes.stderr).toContain('apps/desktop-win/Cargo.lock (osmat-runner)');

    const missingBlock = original.replace(
      /\[\[package\]\]\r?\nname = "osmat-win-driver"\r?\nversion = "[^"]+"/,
      '[[package]]\nname = "other-crate"\nversion = "1.0.0"',
    );
    expect(missingBlock).not.toBe(original);
    writeFileSync(lockPath, missingBlock, 'utf8');

    const missingRes = runScript(CHECK_SCRIPT, [], dir);
    expect(missingRes.status).toBe(1);
    expect(missingRes.stderr).toContain('apps/desktop-win/Cargo.lock (osmat-win-driver): package block not found');
  });

  it('fails check-version-sync.mjs when wire-client.test.ts User-Agent drifts', () => {
    const dir = createFixtureWorkspace();
    const testPath = join(dir, 'packages/plugins/test/wire-client.test.ts');
    const original = readFileSync(testPath, 'utf8');
    const drifted = original.replace(/'User-Agent': 'osmat\/[^']+'/, `'User-Agent': 'osmat/0.0.1'`);
    expect(drifted).not.toBe(original);
    writeFileSync(testPath, drifted, 'utf8');

    const res = runScript(CHECK_SCRIPT, [], dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('wire-client.test.ts User-Agent');
  });

  it('rejects minor > 99 overflow in both check-version-sync.mjs and release-sync.mjs', () => {
    const dir = createFixtureWorkspace();
    const pkgPath = join(dir, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    pkg.version = '2.100.0';
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

    const checkRes = runScript(CHECK_SCRIPT, [], dir);
    expect(checkRes.status).toBe(1);
    expect(checkRes.stderr).toContain('Minor version 100 exceeds 99');
    expect(checkRes.stderr).toContain('Bump major instead');

    const releaseRes = runScript(RELEASE_SCRIPT, ['--bump', '2.100.0'], dir);
    expect(releaseRes.status).toBe(1);
    expect(releaseRes.stderr).toContain('Minor 100 > 99');
    expect(releaseRes.stderr).toContain('Bump major instead');
  });

  it('updates top-level JSON version structurally without mutating earlier nested version fields', () => {
    const dir = createFixtureWorkspace();
    const tauriPath = join(dir, 'apps/desktop-win/src-tauri/tauri.conf.json');
    const originalObj = JSON.parse(readFileSync(tauriPath, 'utf8'));
    const reordered = {
      nestedMeta: { version: '1.0.0' },
      ...originalObj,
    };
    writeFileSync(tauriPath, `${JSON.stringify(reordered, null, 2)}\n`, 'utf8');

    const res = runScript(RELEASE_SCRIPT, ['--bump', '2.10.6'], dir);
    expect(res.status).toBe(0);

    const rawUpdated = readFileSync(tauriPath, 'utf8');
    expect(rawUpdated.includes('\r\n')).toBe(false);
    expect(rawUpdated.endsWith('\n')).toBe(true);

    const parsedUpdated = JSON.parse(rawUpdated);
    expect(parsedUpdated.nestedMeta.version).toBe('1.0.0');
    expect(parsedUpdated.version).toBe('2.10.6');

    const changelogPath = join(dir, 'CHANGELOG.md');
    const rawChangelog = readFileSync(changelogPath, 'utf8');
    const changelog = rawChangelog.replace(
      /^(## \[)/m,
      '## [2.10.6] - 2026-12-22\n\n$1',
    );
    expect(changelog).not.toBe(rawChangelog);
    writeFileSync(changelogPath, changelog, 'utf8');

    const checkRes = runScript(CHECK_SCRIPT, [], dir);
    expect(checkRes.status).toBe(0);
    expect(checkRes.stdout).toContain('v2.10.6 (Android arm64=21060, x86_64=21061)');
  });

  it('rejects JSON manifests missing a top-level string version during release-sync --bump', () => {
    const dir = createFixtureWorkspace();
    const tauriPath = join(dir, 'apps/desktop-win/src-tauri/tauri.conf.json');
    const obj = JSON.parse(readFileSync(tauriPath, 'utf8'));
    delete obj.version;
    writeFileSync(tauriPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');

    const res = runScript(RELEASE_SCRIPT, ['--bump', '2.10.6'], dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('apps/desktop-win/src-tauri/tauri.conf.json: expected top-level string "version" field.');

    const after = JSON.parse(readFileSync(tauriPath, 'utf8'));
    expect('version' in after).toBe(false);
  });
});
