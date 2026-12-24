import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const ROOT = process.cwd();
const HARD_LIMIT = 800;
const WARN_LIMIT = 650;
const EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.css', '.md', '.html', '.rs', '.kt', '.kts']);
const IGNORE_DIRS = new Set([
  'node_modules', 'dist', 'target', 'build', '.gradle', '.git', '.vite',
  'coverage', '.osmat-data', '.osmat-workspace', '_local', 'vendor', 'resources',
]);

function shouldIgnoreDir(entry) {
  if (IGNORE_DIRS.has(entry)) return true;
  if (entry.startsWith('_')) return true;
  if (entry.startsWith('.') && entry !== '.github') return true;
  return false;
}

const violations = [];
const warnings = [];
let checked = 0;

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (IGNORE_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (shouldIgnoreDir(entry)) continue;
      walk(full);
      continue;
    }
    if (!EXTENSIONS.has(extname(entry))) continue;
    if (entry === 'package-lock.json') continue;
    const content = readFileSync(full, 'utf8');
    const lines = content.split('\n').length;
    const hasCr = content.includes('\r');
    const rel = relative(ROOT, full).replaceAll('\\', '/');
    checked += 1;
    if (lines > HARD_LIMIT) {
      violations.push(`${rel}: ${lines} lines (exceeds hard limit ${HARD_LIMIT})`);
    } else if (lines > WARN_LIMIT) {
      warnings.push(`${rel}: ${lines} lines (near limit ${HARD_LIMIT})`);
    }
    if (hasCr) {
      violations.push(`${rel}: contains CRLF (must use LF)`);
    }
  }
}

walk(ROOT);

for (const w of warnings) {
  console.warn(`[WARN] ${w}`);
}

if (violations.length > 0) {
  for (const v of violations) {
    console.error(`[FAIL] ${v}`);
  }
  process.exit(1);
}

console.log(`[OK] Checked ${checked} files — all <= ${HARD_LIMIT} lines and LF-only.`);
