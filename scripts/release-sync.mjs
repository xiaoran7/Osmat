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
 *
 * Author: Tanner
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const ROOT = process.cwd();
const args = process.argv.slice(2);
const windowsOnly = args.includes('--windows-only');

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

function readLf(rel) {
  return readFileSync(join(ROOT, rel), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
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

function archiveDeliverables() {
  const version = JSON.parse(readLf('package.json')).version;
  const winDir = join(ROOT, 'apps/desktop-win');
  const androidDir = join(ROOT, 'apps/android-edge');
  const deliverablesDir = resolve(ROOT, '../../Deliverables/osmat');
  mkdirSync(deliverablesDir, { recursive: true });

  const androidFiles = [
    [join(androidDir, 'app/build/outputs/apk/arm64/release/app-arm64-release.apk'), `Osmat-v${version}-android-arm64-release.apk`],
    [join(androidDir, 'app/build/outputs/apk/x86_64/release/app-x86_64-release.apk'), `Osmat-v${version}-android-x86_64-release.apk`],
  ];
  const copied = [
    ...(windowsOnly ? [] : androidFiles),
    [join(winDir, 'target/release/osmat-desktop.exe'), `Osmat-v${version}-windows-x64-desktop.exe`],
    [join(winDir, 'target/release/osmat-win-driver.exe'), `Osmat-v${version}-windows-x64-win-driver.exe`],
  ];
  for (const [src, dstName] of copied) {
    if (!existsSync(src) || statSync(src).size <= 0) throw new Error(`Missing build output: ${src}`);
    copyFileSync(src, join(deliverablesDir, dstName));
  }

  const zipName = `Osmat-v${version}-windows-x64.zip`;
  const zipPath = join(deliverablesDir, zipName);
  if (existsSync(zipPath)) rmSync(zipPath, { force: true });
  const archiveFiles = [
    'osmat-desktop.exe', 'osmat-runner-native.exe', 'osmat-win-driver.exe', 'icon.ico',
    'hub/osmat-hub.mjs', 'hub/osmat-control.mjs', 'hub/quickjs.wasm', 'hub/node.exe', 'hub/NODE-LICENSE.txt',
    'runner/osmat-runner.exe', 'runner/AGENTHUB-LICENSE.txt',
  ].map(name => {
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
    "  Get-ChildItem -LiteralPath (Join-Path $release 'hub/node_modules/playwright-core') -File -Recurse | ForEach-Object {",
    "    $name = $_.FullName.Substring($release.Length + 1).Replace('\\', '/');",
    "    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($z, $_.FullName, $name) | Out-Null",
    "  }",
    '} finally { $z.Dispose() }',
  ].join('\n');
  const enc = Buffer.from(psZip, 'utf16le').toString('base64');
  const zipRes = spawnSync('powershell.exe', ['-NoProfile', '-EncodedCommand', enc], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: false,
  });
  if (zipRes.status !== 0) throw new Error(`PowerShell zip packaging failed (${zipRes.status})`);

  const keepSet = new Set([...copied.map(([, n]) => n), zipName]);
  for (const name of keepSet) {
    const p = join(deliverablesDir, name);
    if (!existsSync(p) || statSync(p).size <= 0) throw new Error(`Deliverable verification failed: ${name}`);
  }
  for (const existing of readdirSync(deliverablesDir)) {
    if (windowsOnly && !/^Osmat-v\d+\.\d+\.\d+-windows-x64(?:-desktop\.exe|-win-driver\.exe|\.zip)$/.test(existing)) continue;
    if (/^Osmat-v\d+\.\d+\.\d+-/.test(existing) && !keepSet.has(existing)) {
      rmSync(join(deliverablesDir, existing), { force: true });
    }
  }
  console.log(`[OK] Archived ${keepSet.size} verified v${version} deliverables to ${deliverablesDir} and cleaned prior versions.`);
}

function readConfiguredReleaseBase() {
  if (process.env.VITE_OSMAT_RELEASE_BASE !== undefined) {
    return { value: process.env.VITE_OSMAT_RELEASE_BASE.trim(), source: 'env' };
  }
  for (const name of ['.env.production.local', '.env.local', '.env.production', '.env']) {
    const rel = `apps/web/${name}`;
    if (!existsSync(join(ROOT, rel))) continue;
    let found = null;
    for (const rawLine of readLf(rel).split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^VITE_OSMAT_RELEASE_BASE\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      let val = m[1].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1).trim();
      }
      found = val;
    }
    if (found !== null) return { value: found, source: rel };
  }
  return { value: '', source: '' };
}

function assertClientReleaseBaseConfigured() {
  const { value, source } = readConfiguredReleaseBase();
  if (!value) {
    if (args.includes('--allow-relative-release-base')) {
      console.warn('[WARN] VITE_OSMAT_RELEASE_BASE is unset; standalone clients will use /releases/osmat/.');
      return;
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
  console.log(`[release-sync] Client release base (${source}): ${url.href.replace(/\/+$/, '')}/`);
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
  if (args.length === 0) {
    console.log('Usage: node scripts/release-sync.mjs [--bump X.Y.Z] [--check] [--verify-all] [--build-all [--allow-relative-release-base]] [--archive-only]');
  }
} catch (err) {
  console.error(`[FAIL] release-sync: ${err.message}`);
  process.exit(1);
}
