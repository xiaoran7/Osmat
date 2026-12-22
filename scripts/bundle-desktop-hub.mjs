/**
 * Osmat v2.6.2 — Standalone Desktop Local Hub Bundler (`scripts/bundle-desktop-hub.mjs`).
 * Produces a self-contained ESM bundle (`apps/desktop-win/src-tauri/resources/hub/osmat-hub.mjs`)
 * plus sibling `quickjs.wasm` so `osmat-desktop.exe` can auto-boot `:4390` from any install path
 * without needing repo `node_modules` on disk.
 * Author: Tanner
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_ENTRY = join(ROOT, 'apps', 'server', 'src', 'index.ts');
const SERVER_PKG = join(ROOT, 'apps', 'server', 'package.json');
const OUT_DIR = join(ROOT, 'apps', 'desktop-win', 'src-tauri', 'resources', 'hub');
const OUT_FILE = join(OUT_DIR, 'osmat-hub.mjs');

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

const serverPkg = JSON.parse(readFileSync(SERVER_PKG, 'utf8'));
const serverVersion = String(serverPkg.version ?? '').trim();
if (!serverVersion) throw new Error(`Missing version in ${SERVER_PKG}`);

mkdirSync(OUT_DIR, { recursive: true });

await esbuild.build({
  entryPoints: {
    'osmat-hub': SERVER_ENTRY,
    'osmat-control': join(dirname(SERVER_ENTRY), 'control-mcp.ts'),
  },
  outdir: OUT_DIR,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: ['node22'],
  packages: 'bundle',
  external: ['node:*', 'playwright-core'],
  sourcemap: false,
  minify: true,
  legalComments: 'none',
  define: {
    __OSMAT_BUNDLED_VERSION__: JSON.stringify(serverVersion),
  },
  banner: {
    js: [
      '/* Osmat Standalone Desktop Local Hub Bundle — Author: Tanner */',
      "import { createRequire as __osmatCreateRequire } from 'node:module';",
      'const require = __osmatCreateRequire(import.meta.url);',
    ].join('\n'),
  },
});

// Playwright locates browsers.json and runtime resources relative to its installed package.
const playwright = dirname(createRequire(SERVER_PKG).resolve('playwright-core/package.json'));
const playwrightDir = 'node_modules/playwright-core';
cpSync(playwright, join(OUT_DIR, playwrightDir), { recursive: true });
const wasmSrc = require.resolve('quickjs-wasi/quickjs.wasm');
const wasmDest = join(OUT_DIR, 'quickjs.wasm');
copyFileSync(wasmSrc, wasmDest);

const driverCandidates = [
  join(ROOT, 'apps', 'desktop-win', 'target', 'release', 'osmat-win-driver.exe'),
  join(ROOT, 'apps', 'desktop-win', 'target', 'debug', 'osmat-win-driver.exe'),
];
const driverSrc = driverCandidates.find((p) => existsSync(p));
const driverDest = join(OUT_DIR, 'osmat-win-driver.exe');
if (driverSrc) {
  copyFileSync(driverSrc, driverDest);
}

// Use the same Node runtime that built and tested the Windows Hub.
const target = join(ROOT, 'apps', 'desktop-win', 'target');
const releaseTargetHubDir = join(target, 'release', 'hub');
if (process.platform === 'win32') {
  const license = join(dirname(process.execPath), 'LICENSE');
  const cached = join(target, 'node-' + process.version + '-LICENSE.txt');
  if (!existsSync(license) && !existsSync(cached)) {
    const url = 'https://raw.githubusercontent.com/nodejs/node/' + process.version + '/LICENSE';
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error('Cannot load Node.js license for ' + process.version);
    const text = await response.text();
    if (!text.includes('Node.js is licensed')) throw new Error('Invalid Node.js license');
    mkdirSync(target, { recursive: true });
    writeFileSync(cached, text);
  }
  copyFileSync(existsSync(license) ? license : cached, join(OUT_DIR, 'NODE-LICENSE.txt'));
  copyFileSync(process.execPath, join(OUT_DIR, 'node.exe'));
}
if (existsSync(dirname(releaseTargetHubDir))) {
  mkdirSync(releaseTargetHubDir, { recursive: true });
  cpSync(playwright, join(releaseTargetHubDir, playwrightDir), { recursive: true });
  const files = ['osmat-hub.mjs', 'osmat-control.mjs', 'quickjs.wasm'];
  if (driverSrc) files.push('osmat-win-driver.exe');
  if (process.platform === 'win32') files.push('node.exe', 'NODE-LICENSE.txt');
  for (const file of files) copyFileSync(join(OUT_DIR, file), join(releaseTargetHubDir, file));
}

const bundleKb = (statSync(OUT_FILE).size / 1024).toFixed(1);
const wasmKb = (statSync(wasmDest).size / 1024).toFixed(1);
const driverNote = driverSrc ? ` + osmat-win-driver.exe (${(statSync(driverDest).size / 1024).toFixed(1)} KiB)` : '';
console.log(`[osmat-hub-bundle] Built ${OUT_FILE} (${bundleKb} KiB) + quickjs.wasm (${wasmKb} KiB)${driverNote} v${serverVersion}`);
