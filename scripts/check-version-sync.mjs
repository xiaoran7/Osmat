/**
 * Osmat Monorepo Version Single-Source-of-Truth Gate (`scripts/check-version-sync.mjs`).
 * Fails `npm run verify` whenever any workspace package, Rust crate, Tauri config,
 * Android Gradle versionName/versionCode, plugin User-Agent, settings fallback,
 * or top CHANGELOG heading drifts from root `package.json`.
 *
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const ROOT = process.cwd();

function readText(rel) {
  return readFileSync(join(ROOT, rel), 'utf8');
}

function readJson(rel) {
  return JSON.parse(readText(rel));
}

const rootPkg = readJson('package.json');
const version = String(rootPkg.version ?? '').trim();
const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
if (!match) {
  console.error(`[FAIL] Root package.json version "${version}" is not valid SemVer X.Y.Z.`);
  process.exit(1);
}

const major = Number(match[1]);
const minor = Number(match[2]);
const patch = Number(match[3]);
if (minor > 99) {
  console.error(
    `[FAIL] Minor version ${minor} exceeds 99 and collides with Android versionCode scheme (major*10000 + minor*100 + patch*10 + abi). Bump major instead.`,
  );
  process.exit(1);
}
if (patch > 9) {
  console.error(
    `[FAIL] Patch version ${patch} exceeds 9 and collides with Android versionCode scheme (major*10000 + minor*100 + patch*10 + abi). Bump minor instead.`,
  );
  process.exit(1);
}
const expectedArm64Code = major * 10000 + minor * 100 + patch * 10;
const expectedX86Code = expectedArm64Code + 1;

const failures = [];

function expectEqual(label, actual, expected) {
  if (actual !== expected) {
    failures.push(`${label}: expected "${expected}", got "${actual}"`);
  }
}

function expectMatch(rel, regex, expected, label = rel) {
  const txt = readText(rel);
  const m = regex.exec(txt);
  if (!m) {
    failures.push(`${label}: pattern ${regex} not found`);
    return;
  }
  expectEqual(label, m[1], String(expected));
}

const pkgFiles = [
  'packages/protocol/package.json',
  'packages/harness/package.json',
  'packages/mobile-bridge/package.json',
  'packages/plugins/package.json',
  'apps/server/package.json',
  'apps/web/package.json',
  'apps/desktop-win/package.json',
  'apps/android-edge/package.json',
];
for (const rel of pkgFiles) {
  expectEqual(rel, readJson(rel).version, version);
}

const lock = readJson('package-lock.json');
expectEqual('package-lock.json (root)', lock.version, version);
for (const workspace of ['', ...pkgFiles.map(rel => dirname(rel))]) {
  expectEqual(`package-lock.json (packages["${workspace}"])`, lock.packages[workspace]?.version, version);
}

expectEqual('apps/desktop-win/src-tauri/tauri.conf.json', readJson('apps/desktop-win/src-tauri/tauri.conf.json').version, version);

for (const cargoRel of [
  'apps/desktop-win/src-tauri/Cargo.toml',
  'apps/desktop-win/crates/osmat-runner/Cargo.toml',
  'apps/desktop-win/crates/win-driver/Cargo.toml',
]) {
  expectMatch(cargoRel, /^version\s*=\s*"([^"]+)"/m, version);
}

const cargoLock = readText('apps/desktop-win/Cargo.lock').replace(/\r\n/g, '\n');
for (const crateName of ['osmat-desktop', 'osmat-runner', 'osmat-win-driver']) {
  const crateMatch = new RegExp(`^\\[\\[package\\]\\]\\nname\\s*=\\s*"${crateName}"\\nversion\\s*=\\s*"([^"]+)"`, 'm').exec(cargoLock);
  if (!crateMatch) {
    failures.push(`apps/desktop-win/Cargo.lock (${crateName}): package block not found`);
  } else {
    expectEqual(`apps/desktop-win/Cargo.lock (${crateName})`, crateMatch[1], version);
  }
}

const gradle = readText('apps/android-edge/app/build.gradle.kts');
const verNameMatch = /versionName\s*=\s*"([^"]+)"/.exec(gradle);
expectEqual('build.gradle.kts (versionName)', verNameMatch?.[1] ?? 'missing', version);
const defaultCodeMatch = /defaultConfig\s*\{[\s\S]*?versionCode\s*=\s*(\d+)/.exec(gradle);
expectEqual('build.gradle.kts (defaultConfig versionCode)', defaultCodeMatch?.[1] ?? 'missing', String(expectedArm64Code));
const arm64Match = /create\("arm64"\)\s*\{[\s\S]*?versionCode\s*=\s*(\d+)/.exec(gradle);
const x86Match = /create\("x86_64"\)\s*\{[\s\S]*?versionCode\s*=\s*(\d+)/.exec(gradle);
expectEqual('build.gradle.kts (arm64 versionCode)', arm64Match?.[1] ?? 'missing', String(expectedArm64Code));
expectEqual('build.gradle.kts (x86_64 versionCode)', x86Match?.[1] ?? 'missing', String(expectedX86Code));

expectMatch(
  'apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/keepalive/LoopbackControlServer.kt',
  /const val SERVER_VERSION\s*=\s*"([^"]+)"/,
  version,
  'LoopbackControlServer.SERVER_VERSION',
);

expectMatch('packages/plugins/src/wire-client.ts', /const OSMAT_WIRE_USER_AGENT\s*=\s*'osmat\/([^']+)'/, version, 'wire-client.ts User-Agent');
expectMatch('packages/plugins/test/wire-client.test.ts', /'User-Agent':\s*'osmat\/([^']+)'/, version, 'wire-client.test.ts User-Agent');
expectMatch('packages/plugins/src/agenthub-plugin.ts', /id:\s*'osmat',[\s\S]*?version:\s*'([^']+)'/, version, 'agenthub-plugin.ts ACP version');
expectMatch('packages/plugins/src/agenthub-plugin.ts', /id:\s*'agenthub-remote-v3',[\s\S]*?version:\s*'([^']+)'/, version, 'agenthub-plugin.ts manifest version');
expectMatch('packages/plugins/src/magpie-cloud-client.ts', /'User-Agent':\s*'osmat-magpie-plugin\/([^']+)'/, version, 'magpie-cloud-client.ts User-Agent');

expectMatch('apps/web/src/lib/clientRelease.ts', /import \{ version \} from '([^']+)'/, '../../package.json', 'client release version source');

expectMatch('CHANGELOG.md', /^## \[(\d+\.\d+\.\d+)\]/m, version, 'CHANGELOG.md top heading');

if (failures.length > 0) {
  console.error(`[FAIL] Version sync check failed for target v${version} (Android ${expectedArm64Code}/${expectedX86Code}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(`[OK] All monorepo versions aligned at v${version} (Android arm64=${expectedArm64Code}, x86_64=${expectedX86Code}).`);
