/**
 * Osmat v2.6.2 — Standalone Desktop Local Hub Bundler (`scripts/bundle-desktop-hub.mjs`).
 * Produces a self-contained ESM bundle (`apps/desktop-win/src-tauri/resources/hub/osmat-hub.mjs`)
 * plus sibling `quickjs.wasm` so `osmat-desktop.exe` can auto-boot `:4390` from any install path
 * without needing repo `node_modules` on disk.
 * Author: Tanner
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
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
const serverVersion = String(serverPkg.version || '2.6.2').trim();

mkdirSync(OUT_DIR, { recursive: true });

await esbuild.build({
  entryPoints: [SERVER_ENTRY],
  outfile: OUT_FILE,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: ['node22'],
  packages: 'bundle',
  external: ['node:*'],
  sourcemap: false,
  minify: false,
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

const releaseTargetHubDir = join(ROOT, 'apps', 'desktop-win', 'target', 'release', 'hub');
if (existsSync(dirname(releaseTargetHubDir))) {
  mkdirSync(releaseTargetHubDir, { recursive: true });
  copyFileSync(OUT_FILE, join(releaseTargetHubDir, 'osmat-hub.mjs'));
  copyFileSync(wasmDest, join(releaseTargetHubDir, 'quickjs.wasm'));
  if (driverSrc) {
    copyFileSync(driverDest, join(releaseTargetHubDir, 'osmat-win-driver.exe'));
  }
}

const bundleKb = (statSync(OUT_FILE).size / 1024).toFixed(1);
const wasmKb = (statSync(wasmDest).size / 1024).toFixed(1);
const driverNote = driverSrc ? ` + osmat-win-driver.exe (${(statSync(driverDest).size / 1024).toFixed(1)} KiB)` : '';
console.log(`[osmat-hub-bundle] Built ${OUT_FILE} (${bundleKb} KiB) + quickjs.wasm (${wasmKb} KiB)${driverNote} v${serverVersion}`);
