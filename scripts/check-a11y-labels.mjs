#!/usr/bin/env node
/**
 * Zero-dependency static TSX accessibility label checker (`scripts/check-a11y-labels.mjs`).
 * Scans `apps/web/src/**\/*.tsx` (or a custom path passed via argv[2]) for:
 *   1. `form-control-missing-label` — `<input>` / `<textarea>` without an accessible label
 *   2. `icon-only-button-missing-name` — `<button>` containing only icons without an accessible name
 *
 * Exits 0 on clean scan, non-zero if any violation is detected.
 * Author: Tanner
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

const ROOT = process.cwd();
const DEFAULT_TARGET = join(ROOT, 'apps', 'web', 'src');
const IGNORE_DIRS = new Set(['node_modules', 'dist', 'build', '.git', '.vite', 'coverage']);

function collectTsxFiles(targetPath) {
  const st = statSync(targetPath);
  if (st.isFile()) return extname(targetPath) === '.tsx' ? [targetPath] : [];
  const files = [];
  for (const entry of readdirSync(targetPath)) {
    if (IGNORE_DIRS.has(entry)) continue;
    const full = join(targetPath, entry);
    const childStat = statSync(full);
    if (childStat.isDirectory()) {
      files.push(...collectTsxFiles(full));
    } else if (extname(entry) === '.tsx') {
      files.push(full);
    }
  }
  return files;
}

/** Skip a quoted string (`'`, `"`, `` ` ``) starting at `i`, returning index after closing quote. */
function skipString(src, i) {
  const quote = src[i];
  i += 1;
  while (i < src.length) {
    if (src[i] === '\\') {
      i += 2;
      continue;
    }
    if (quote === '`' && src[i] === '$' && src[i + 1] === '{') {
      i = skipBraces(src, i + 1);
      continue;
    }
    if (src[i] === quote) return i + 1;
    i += 1;
  }
  return i;
}

/** Skip a balanced `{ ... }` expression starting at `i` (where `src[i] === '{'`). */
function skipBraces(src, i) {
  let depth = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipString(src, i);
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return i;
}

/** Parse attributes from a JSX opening tag body (between tag name and `>` or `/>`). */
function parseAttributes(attrText) {
  const attrs = new Map();
  let i = 0;
  const len = attrText.length;
  while (i < len) {
    while (i < len && /\s/.test(attrText[i])) i += 1;
    if (i >= len) break;
    if (attrText[i] === '{') {
      // Spread attribute like `{...props}`
      i = skipBraces(attrText, i);
      continue;
    }
    const nameStart = i;
    while (i < len && /[A-Za-z0-9_:-]/.test(attrText[i])) i += 1;
    const name = attrText.slice(nameStart, i);
    if (!name) {
      i += 1;
      continue;
    }
    while (i < len && /\s/.test(attrText[i])) i += 1;
    if (attrText[i] !== '=') {
      attrs.set(name, { kind: 'boolean', raw: 'true' });
      continue;
    }
    i += 1; // skip '='
    while (i < len && /\s/.test(attrText[i])) i += 1;
    if (attrText[i] === '"' || attrText[i] === "'") {
      const quote = attrText[i];
      const valStart = i + 1;
      i = skipString(attrText, i);
      const raw = attrText.slice(valStart, i - 1);
      attrs.set(name, { kind: 'string', raw, quote });
    } else if (attrText[i] === '{') {
      const valStart = i + 1;
      i = skipBraces(attrText, i);
      const raw = attrText.slice(valStart, i - 1).trim();
      attrs.set(name, { kind: 'expr', raw });
    }
  }
  return attrs;
}

function hasNonEmptyAttr(attrs, name) {
  const entry = attrs.get(name);
  if (!entry) return false;
  if (entry.kind === 'string') return entry.raw.trim().length > 0;
  if (entry.kind === 'expr') return entry.raw.length > 0 && entry.raw !== 'undefined' && entry.raw !== 'null' && entry.raw !== "''" && entry.raw !== '""';
  return false;
}

function normalizeIdValue(entry) {
  if (!entry) return null;
  if (entry.kind === 'string') return `str:${entry.raw.trim()}`;
  if (entry.kind === 'expr') return `expr:${entry.raw.replace(/\s+/g, '')}`;
  return null;
}

function getLineNumber(src, offset) {
  let line = 1;
  for (let i = 0; i < offset; i += 1) {
    if (src.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Scan a single TSX file into JSX tag events (open, self-closing, close)
 * while ignoring comments and string literals outside JSX text.
 */
function scanJsxTags(src) {
  const tags = [];
  let i = 0;
  const len = src.length;

  while (i < len) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipString(src, i);
      continue;
    }
    if (ch === '<') {
      // Closing tag `</TagName>`
      if (src[i + 1] === '/') {
        const match = src.slice(i + 2).match(/^([A-Za-z][A-Za-z0-9_.-]*)\s*>/);
        if (match) {
          tags.push({
            kind: 'close',
            name: match[1],
            start: i,
            end: i + 2 + match[0].length,
          });
          i = i + 2 + match[0].length;
          continue;
        }
      }
      // Opening tag `<TagName ...>` (avoid TypeScript generics like `foo<Bar>` by checking previous char)
      const prev = i > 0 ? src[i - 1] : '';
      const isLikelyGeneric = /[A-Za-z0-9_$\])]/.test(prev);
      const nameMatch = !isLikelyGeneric && src.slice(i + 1).match(/^([A-Za-z][A-Za-z0-9_.-]*)(?=[\s/>])/);
      if (nameMatch) {
        const tagName = nameMatch[1];
        const attrStart = i + 1 + tagName.length;
        let j = attrStart;
        let closed = false;
        let selfClosing = false;
        while (j < len) {
          const c = src[j];
          if (c === "'" || c === '"' || c === '`') {
            j = skipString(src, j);
            continue;
          }
          if (c === '{') {
            j = skipBraces(src, j);
            continue;
          }
          if (c === '/' && src[j + 1] === '>') {
            selfClosing = true;
            closed = true;
            j += 2;
            break;
          }
          if (c === '>') {
            closed = true;
            j += 1;
            break;
          }
          // Abort if we hit another unquoted `<` or `;` (means this was a comparison `<` or TS generic)
          if (c === '<' || c === ';') break;
          j += 1;
        }
        if (closed) {
          const attrEnd = selfClosing ? j - 2 : j - 1;
          const attrText = src.slice(attrStart, attrEnd);
          tags.push({
            kind: selfClosing ? 'self' : 'open',
            name: tagName,
            start: i,
            end: j,
            attrs: parseAttributes(attrText),
          });
          i = j;
          continue;
        }
      }
    }
    i += 1;
  }
  return tags;
}

/**
 * Determine whether the inner JSX of a `<button>...</button>` consists exclusively
 * of icon elements (`<Icon... />`, `<svg ...>...</svg>`) or whitespace.
 */
function isIconOnlyButtonBody(body) {
  // Remove JSX comments `{/* ... */}`
  let stripped = body.replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
  // Remove `<svg ...>...</svg>` and `<svg ... />`
  stripped = stripped.replace(/<svg\b[\s\S]*?<\/svg>/gi, '').replace(/<svg\b[^>]*\/>/gi, '');
  // Remove `<Icon... />` self-closing icon components (handles nested `{...}` via iterative scan)
  const innerTags = scanJsxTags(stripped);
  let hasIcon = /<svg\b/i.test(body);
  let nonIconContent = stripped;
  const rangesToRemove = [];

  for (const tag of innerTags) {
    if (tag.kind === 'self' && /^Icon[A-Z0-9_]/.test(tag.name)) {
      hasIcon = true;
      rangesToRemove.push([tag.start, tag.end]);
    }
  }
  if (!hasIcon) return false;

  // Remove matched Icon tags from back to front
  rangesToRemove.sort((a, b) => b[0] - a[0]);
  for (const [start, end] of rangesToRemove) {
    nonIconContent = nonIconContent.slice(0, start) + nonIconContent.slice(end);
  }

  return nonIconContent.trim().length === 0;
}

export function checkFile(filePath) {
  const src = readFileSync(filePath, 'utf8');
  const tags = scanJsxTags(src);
  const violations = [];

  // Pass 1: collect all `<label htmlFor={...}>` and `<SettingsFieldRow htmlFor={...}>` targets
  const labeledIds = new Set();
  for (const tag of tags) {
    if ((tag.name === 'label' || tag.name === 'SettingsFieldRow') && tag.kind !== 'close') {
      const forVal = normalizeIdValue(tag.attrs.get('htmlFor'));
      if (forVal) labeledIds.add(forVal);
    }
  }

  // Pass 2: walk tags maintaining ancestor stack for `<label>` and `<FormField>`, and match `<button>` ranges
  let labelDepth = 0;
  let formFieldDepth = 0;
  const buttonStack = [];

  for (const tag of tags) {
    if (tag.name === 'label') {
      if (tag.kind === 'open') labelDepth += 1;
      else if (tag.kind === 'close' && labelDepth > 0) labelDepth -= 1;
    }
    if (tag.name === 'FormField') {
      if (tag.kind === 'open') formFieldDepth += 1;
      else if (tag.kind === 'close' && formFieldDepth > 0) formFieldDepth -= 1;
    }

    if (tag.name === 'button') {
      if (tag.kind === 'open') {
        buttonStack.push(tag);
      } else if (tag.kind === 'close' && buttonStack.length > 0) {
        const openTag = buttonStack.pop();
        const hasName =
          hasNonEmptyAttr(openTag.attrs, 'aria-label') ||
          hasNonEmptyAttr(openTag.attrs, 'aria-labelledby') ||
          hasNonEmptyAttr(openTag.attrs, 'title');
        if (!hasName) {
          const body = src.slice(openTag.end, tag.start);
          if (isIconOnlyButtonBody(body)) {
            violations.push({
              rule: 'icon-only-button-missing-name',
              file: filePath,
              line: getLineNumber(src, openTag.start),
              message: 'Icon-only <button> is missing an accessible name (use IconButton or aria-label)',
            });
          }
        }
      }
    }

    if ((tag.name === 'input' || tag.name === 'textarea') && tag.kind !== 'close') {
      const attrs = tag.attrs;
      // Skip hidden inputs
      const typeAttr = attrs.get('type');
      if (tag.name === 'input' && typeAttr?.kind === 'string' && typeAttr.raw.toLowerCase() === 'hidden') {
        continue;
      }
      const hiddenAttr = attrs.get('hidden');
      if (hiddenAttr && (hiddenAttr.kind === 'boolean' || (hiddenAttr.kind === 'expr' && hiddenAttr.raw === 'true'))) {
        continue;
      }

      const hasDirectName =
        hasNonEmptyAttr(attrs, 'aria-label') ||
        hasNonEmptyAttr(attrs, 'aria-labelledby') ||
        hasNonEmptyAttr(attrs, 'title');
      const wrappedInLabel = labelDepth > 0;
      const idVal = normalizeIdValue(attrs.get('id'));
      const matchedHtmlFor = idVal !== null && labeledIds.has(idVal);
      const insideFormFieldWithId = formFieldDepth > 0 && idVal !== null;

      if (!hasDirectName && !wrappedInLabel && !matchedHtmlFor && !insideFormFieldWithId) {
        violations.push({
          rule: 'form-control-missing-label',
          file: filePath,
          line: getLineNumber(src, tag.start),
          message: `<${tag.name}> is missing an accessible label (use FormField, HiddenFileInput, <label htmlFor>, or aria-label)`,
        });
      }
    }
  }

  return violations;
}

export function runCheck(targetPath = DEFAULT_TARGET) {
  const files = collectTsxFiles(targetPath);
  const violations = [];
  for (const file of files) {
    violations.push(...checkFile(file));
  }
  return { filesCount: files.length, violations };
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isDirectRun) {
  const target = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_TARGET;
  const { filesCount, violations } = runCheck(target);
  if (violations.length > 0) {
    for (const v of violations) {
      const rel = relative(ROOT, v.file).replaceAll('\\', '/');
      console.error(`[FAIL] ${rel}:${v.line} [${v.rule}] ${v.message}`);
    }
    console.error(`\n[FAIL] Found ${violations.length} accessibility label violation(s) across ${filesCount} TSX files.`);
    process.exit(1);
  }
  console.log(`[OK] Checked ${filesCount} TSX files — 0 form-control-missing-label, 0 icon-only-button-missing-name.`);
}
