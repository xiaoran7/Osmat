/**
 * Osmat CSS Guardrails Gate (`scripts/check-css-guardrails.mjs`).
 * Scans all `.css` files under `apps/web/src` and enforces the repo-wide
 * `!important` budget (`<= 90`).
 *
 * Author: Tanner
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const ROOT = process.cwd();
const TARGET_DIR = join(ROOT, 'apps', 'web', 'src');
const MAX_IMPORTANT = 90;
const IGNORE_DIRS = new Set(['node_modules', 'dist', 'vendor']);
const IMPORTANT_RE = /!\s*important\b/gi;

if (!existsSync(TARGET_DIR)) {
  console.error(`[FAIL] CSS guardrail target directory not found: ${relative(ROOT, TARGET_DIR)}`);
  process.exit(1);
}

const fileCounts = [];
let filesChecked = 0;
let total = 0;

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (IGNORE_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full);
      continue;
    }
    if (extname(entry).toLowerCase() !== '.css') continue;
    const content = readFileSync(full, 'utf8');
    const matches = content.match(IMPORTANT_RE);
    const count = matches ? matches.length : 0;
    const rel = relative(ROOT, full).replaceAll('\\', '/');
    filesChecked += 1;
    total += count;
    if (count > 0) {
      fileCounts.push({ rel, count });
    }
  }
}

walk(TARGET_DIR);

if (total > MAX_IMPORTANT) {
  console.error(
    `[FAIL] CSS !important count ${total} exceeds budget ${MAX_IMPORTANT} across ${filesChecked} CSS files:`,
  );
  fileCounts
    .sort((a, b) => b.count - a.count || a.rel.localeCompare(b.rel))
    .forEach(({ rel, count }) => {
      console.error(`  ${rel}: ${count}`);
    });
  process.exit(1);
}

console.log(
  `[OK] Checked ${filesChecked} CSS files — ${total}/${MAX_IMPORTANT} !important occurrences.`,
);
