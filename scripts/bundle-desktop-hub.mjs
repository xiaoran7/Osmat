/**
 * Osmat v2.6.2 — Standalone Desktop Local Hub Bundler (`scripts/bundle-desktop-hub.mjs`).
 * Produces a self-contained ESM bundle (`apps/desktop-win/src-tauri/resources/hub/osmat-hub.mjs`)
 * plus sibling `quickjs.wasm` so `osmat-desktop.exe` can auto-boot `:4390` from any install path
 * without needing repo `node_modules` on disk.
 * Author: Tanner
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLAYWRIGHT_REL_DIR = 'node_modules/playwright-core';

export function formatHubBundleVersionStamp(version) {
  return `/* Osmat Standalone Desktop Local Hub Bundle v${version} — Author: Tanner */`;
}

export function syncPlaywrightCore(playwrightSrcDir, targetHubDir) {
  const dest = join(targetHubDir, PLAYWRIGHT_REL_DIR);
  rmSync(dest, { recursive: true, force: true });
  cpSync(playwrightSrcDir, dest, { recursive: true });
  return dest;
}

export function resolveWinDriverPath(rootDir = ROOT, options = {}) {
  const cliArgs = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const allowDebugDriver =
    options.allowDebugDriver ??
    (cliArgs.includes('--allow-debug-driver') || env.OSMAT_ALLOW_DEBUG_DRIVER === '1');

  const releasePath = join(rootDir, 'apps', 'desktop-win', 'target', 'release', 'osmat-win-driver.exe');
  if (existsSync(releasePath) && statSync(releasePath).size > 0) {
    return { path: releasePath, isDebug: false };
  }

  const debugPath = join(rootDir, 'apps', 'desktop-win', 'target', 'debug', 'osmat-win-driver.exe');
  if (allowDebugDriver && existsSync(debugPath) && statSync(debugPath).size > 0) {
    console.warn(`[WARN] Using debug driver via explicit dev override: ${debugPath}`);
    return { path: debugPath, isDebug: true };
  }

  throw new Error(
    `Missing release driver binary: ${releasePath}. Build it first or pass --allow-debug-driver (or OSMAT_ALLOW_DEBUG_DRIVER=1) for local dev.`,
  );
}

export async function bundleDesktopHub(options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const serverEntry = join(rootDir, 'apps', 'server', 'src', 'index.ts');
  const serverPkgPath = join(rootDir, 'apps', 'server', 'package.json');
  const outDir = join(rootDir, 'apps', 'desktop-win', 'src-tauri', 'resources', 'hub');
  const outFile = join(outDir, 'osmat-hub.mjs');

  const require = createRequire(import.meta.url);
  const esbuild = options.esbuild ?? require('esbuild');

  const serverPkg = JSON.parse(readFileSync(serverPkgPath, 'utf8'));
  const serverVersion = String(serverPkg.version ?? '').trim();
  if (!serverVersion) throw new Error(`Missing version in ${serverPkgPath}`);

  const { path: driverSrc } = resolveWinDriverPath(rootDir, options);

  mkdirSync(outDir, { recursive: true });

  await esbuild.build({
    entryPoints: {
      'osmat-hub': serverEntry,
      'osmat-control': join(dirname(serverEntry), 'control-mcp.ts'),
    },
    outdir: outDir,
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
        formatHubBundleVersionStamp(serverVersion),
        "import { createRequire as __osmatCreateRequire } from 'node:module';",
        'const require = __osmatCreateRequire(import.meta.url);',
      ].join('\n'),
    },
  });

  // Playwright locates browsers.json and runtime resources relative to its installed package.
  const playwright = options.playwrightDir ?? dirname(createRequire(serverPkgPath).resolve('playwright-core/package.json'));
  syncPlaywrightCore(playwright, outDir);
  const wasmSrc = options.wasmSrc ?? require.resolve('quickjs-wasi/quickjs.wasm');
  const wasmDest = join(outDir, 'quickjs.wasm');
  copyFileSync(wasmSrc, wasmDest);

  const driverDest = join(outDir, 'osmat-win-driver.exe');
  copyFileSync(driverSrc, driverDest);

  // Use the same Node runtime that built and tested the Windows Hub.
  const target = join(rootDir, 'apps', 'desktop-win', 'target');
  const releaseTargetHubDir = join(target, 'release', 'hub');
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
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
    copyFileSync(existsSync(license) ? license : cached, join(outDir, 'NODE-LICENSE.txt'));
    copyFileSync(process.execPath, join(outDir, 'node.exe'));
  }
  if (existsSync(dirname(releaseTargetHubDir))) {
    mkdirSync(releaseTargetHubDir, { recursive: true });
    syncPlaywrightCore(playwright, releaseTargetHubDir);
    const files = ['osmat-hub.mjs', 'osmat-control.mjs', 'quickjs.wasm', 'osmat-win-driver.exe'];
    if (platform === 'win32') files.push('node.exe', 'NODE-LICENSE.txt');
    for (const file of files) copyFileSync(join(outDir, file), join(releaseTargetHubDir, file));
  }

  const bundleKb = (statSync(outFile).size / 1024).toFixed(1);
  const wasmKb = (statSync(wasmDest).size / 1024).toFixed(1);
  const driverNote = ` + osmat-win-driver.exe (${(statSync(driverDest).size / 1024).toFixed(1)} KiB)`;
  console.log(`[osmat-hub-bundle] Built ${outFile} (${bundleKb} KiB) + quickjs.wasm (${wasmKb} KiB)${driverNote} v${serverVersion}`);
  return { outDir, outFile, driverSrc, serverVersion };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  await bundleDesktopHub();
}
