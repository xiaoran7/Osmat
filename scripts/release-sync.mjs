/**
 * Osmat Unified Release & Version-Alignment Orchestrator (`scripts/release-sync.mjs`).
 * Single-command entrypoint preventing version drift and stale-build releases across
 * Gitea, Cloud `osmat-hub`, Windows Desktop, and Android Dual-ABI APKs.
 *
 * Usage:
 *   node scripts/release-sync.mjs --bump <X.Y.Z>      Bump all monorepo version files (UTF-8 LF)
 *   node scripts/release-sync.mjs --check             Verify version sync & clean git/origin alignment
 *   node scripts/release-sync.mjs --verify-all        Run verify + real-browser viewport smoke + Android tests
 *   node scripts/release-sync.mjs --build-all         Sequentially build Windows + Android & archive Deliverables
 *
 * Author: Tanner
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const ROOT = process.cwd();
const args = process.argv.slice(2);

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
  if (patch > 9) {
    throw new Error(`Patch ${patch} > 9 collides with Android versionCode formula. Bump minor instead.`);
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
    const updated = readLf(rel).replace(/"version": "\d+\.\d+\.\d+"/, `"version": "${nextVersion}"`);
    writeLf(rel, updated);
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
  for (const uiRel of [
    'apps/web/src/components/OsmatSettingsPage.tsx',
    'apps/web/src/components/SettingsPluginsAndSystemPanels.tsx',
  ]) {
    writeLf(uiRel, readLf(uiRel).replace(/store\.serverVersion \|\| '\d+\.\d+\.\d+'/g, `store.serverVersion || '${nextVersion}'`));
  }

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

  const copied = [
    [join(androidDir, 'app/build/outputs/apk/arm64/release/app-arm64-release.apk'), `Osmat-v${version}-android-arm64-release.apk`],
    [join(androidDir, 'app/build/outputs/apk/x86_64/release/app-x86_64-release.apk'), `Osmat-v${version}-android-x86_64-release.apk`],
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
  const psZip = [
    'Add-Type -AssemblyName System.IO.Compression;',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
    `$z = [System.IO.Compression.ZipFile]::Open('${zipPath.replaceAll("'", "''")}', [System.IO.Compression.ZipArchiveMode]::Create);`,
    'try {',
    `  @(@('${join(winDir, 'target/release/osmat-desktop.exe')}','osmat-desktop.exe'),@('${join(winDir, 'target/release/osmat-runner-native.exe')}','osmat-runner-native.exe'),@('${join(winDir, 'target/release/osmat-win-driver.exe')}','osmat-win-driver.exe'),@('${join(winDir, 'src-tauri/resources/hub/osmat-hub.mjs')}','hub/osmat-hub.mjs'),@('${join(winDir, 'src-tauri/resources/hub/quickjs.wasm')}','hub/quickjs.wasm'),@('${join(winDir, 'src-tauri/resources/runner/osmat-runner.exe')}','runner/osmat-runner.exe')) | ForEach-Object { [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($z, $_[0], $_[1], [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null }`,
    '} finally { $z.Dispose() }',
  ].join(' ');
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
    if (/^Osmat-v\d+\.\d+\.\d+-/.test(existing) && !keepSet.has(existing)) {
      rmSync(join(deliverablesDir, existing), { force: true });
    }
  }
  console.log(`[OK] Archived 5 verified v${version} deliverables to ${deliverablesDir} and cleaned prior versions.`);
}

function buildAllAndArchive() {
  const winDir = join(ROOT, 'apps/desktop-win');
  const androidDir = join(ROOT, 'apps/android-edge');

  // Sequential build (respects 15.3G RAM limit: never overlap Rust & Gradle)
  run('npm', ['run', 'build:driver'], winDir);
  run('cargo', ['build', '--release', '--manifest-path', 'Cargo.toml', '-p', 'osmat-runner'], winDir);
  run('npm', ['run', 'build:hub'], winDir);
  run('npm', ['run', 'stage:runner'], winDir);
  run('cargo', ['build', '--release', '--manifest-path', 'Cargo.toml', '-p', 'osmat-desktop'], winDir);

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
    console.log('Usage: node scripts/release-sync.mjs [--bump X.Y.Z] [--check] [--verify-all] [--build-all] [--archive-only]');
  }
} catch (err) {
  console.error(`[FAIL] release-sync: ${err.message}`);
  process.exit(1);
}
