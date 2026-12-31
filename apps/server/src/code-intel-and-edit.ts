/**
 * Server-Side Fuzzy Multi-Hunk Edit Engine, Content-Hash Read Tokens, Post-Edit Syntax/Line Checks,
 * and AST `code_outline` / `symbol_search` (`code-intel-and-edit.ts`).
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { extname, resolve } from 'node:path';
import {
  extractRegexCodeOutline,
  isCodeOutlinePath,
  matchesSymbolQueryPrefilter,
  splitSymbolQueryTokens,
} from '@osmat/harness';
import type { CodeOutlineSymbol, SymbolSearchHit, WorkspaceEditHunk } from '@osmat/protocol';

const _require = createRequire(import.meta.url);
type TsModuleLike = typeof import('typescript');
let cachedTsMod: TsModuleLike | null | undefined;

function tryLoadTypeScript(): TsModuleLike | null {
  if (cachedTsMod !== undefined) return cachedTsMod;
  try {
    cachedTsMod = _require('typescript') as TsModuleLike;
  } catch {
    cachedTsMod = null;
  }
  return cachedTsMod;
}

/** Deterministic content-hash readToken surviving restarts and catching external disk edits. */
export function computeContentReadToken(raw: string | Buffer): string {
  return `sha256:${createHash('sha256').update(raw).digest('hex').slice(0, 24)}`;
}

function toLf(raw: string): string {
  return raw.indexOf('\r') === -1 ? raw : raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function leadingIndentWidth(line: string): number {
  let w = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charCodeAt(i);
    if (ch === 32) w += 1;
    else if (ch === 9) w += 2;
    else break;
  }
  return w;
}

function leadingIndentPrefix(line: string): string {
  const m = /^[ \t]*/.exec(line);
  return m ? m[0] : '';
}

function blockUsesTabs(lines: string[]): boolean {
  return lines.some((line) => line.trim().length > 0 && leadingIndentPrefix(line).includes('\t'));
}

// A tab is two columns here. Emit pure tabs or pure spaces matching the matched block style.
function reindentLine(line: string, oldWidth: number, targetPrefix: string, useTabs: boolean): string {
  if (!line.trim()) return '';
  const baseWidth = leadingIndentWidth(targetPrefix);
  const delta = leadingIndentWidth(line) - oldWidth;
  if (useTabs) {
    const deltaTabs = delta > 0 ? Math.ceil(delta / 2) : delta < 0 ? Math.floor(delta / 2) : 0;
    const targetTabs = Math.max(0, Math.floor(baseWidth / 2) + deltaTabs);
    return '\t'.repeat(targetTabs) + line.trimStart();
  }
  const targetWidth = Math.max(0, baseWidth + delta);
  return ' '.repeat(targetWidth) + line.trimStart();
}

function findClosestSnippet(fileLines: string[], needleRaw: string): string {
  if (fileLines.length === 0) return '';
  const needleLine =
    toLf(needleRaw)
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? '';
  if (!needleLine) return '';
  const needleTokens = new Set(needleLine.toLowerCase().split(/[^a-z0-9_]+/i).filter((t) => t.length >= 2));
  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < fileLines.length; i += 1) {
    const cand = fileLines[i]!.trim().toLowerCase();
    if (!cand) continue;
    let score = 0;
    if (cand.includes(needleLine.toLowerCase()) || needleLine.toLowerCase().includes(cand)) score += 10;
    for (const tok of needleTokens) {
      if (cand.includes(tok)) score += 2;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  const start = Math.max(0, bestIdx - 10);
  const end = Math.min(fileLines.length - 1, bestIdx + 10);
  const snippet: string[] = [];
  for (let i = start; i <= end; i += 1) {
    snippet.push(`${i + 1}|${fileLines[i]!}`);
  }
  return snippet.join('\n');
}

function applySingleSmartHunk(
  currentLf: string,
  relPath: string,
  hunk: WorkspaceEditHunk,
): { ok: true; nextLf: string; matchMode: 'exact' | 'trim-ws' | 'indent-fuzzy' } | { ok: false; error: string } {
  const oldLf = toLf(hunk.oldText);
  const newLf = toLf(hunk.newText);
  if (!oldLf) {
    return { ok: false, error: `Empty oldText is not allowed when editing "${relPath}".` };
  }

  // Tier 1: Exact substring match
  const exactIdx = currentLf.indexOf(oldLf);
  if (exactIdx !== -1) {
    if (!hunk.replaceAll && currentLf.indexOf(oldLf, exactIdx + 1) !== -1) {
      return {
        ok: false,
        error: `oldText matched multiple locations in "${relPath}". Provide more surrounding context lines or set replaceAll=true.`,
      };
    }
    if (hunk.replaceAll) {
      return { ok: true, nextLf: currentLf.split(oldLf).join(newLf), matchMode: 'exact' };
    }
    return {
      ok: true,
      nextLf: `${currentLf.slice(0, exactIdx)}${newLf}${currentLf.slice(exactIdx + oldLf.length)}`,
      matchMode: 'exact',
    };
  }

  const oldEndsNl = oldLf.endsWith('\n');
  const oldForLines = oldEndsNl ? oldLf.slice(0, -1) : oldLf;
  const newForLines = oldEndsNl && newLf.endsWith('\n') ? newLf.slice(0, -1) : newLf;
  const fileLines = currentLf.split('\n');
  const oldLines = oldForLines.split('\n');
  const newLines = oldEndsNl && newLf === '' ? [] : newForLines.split('\n');
  const winLen = oldLines.length;

  if (winLen <= fileLines.length) {
    const trimmedOld = oldLines.map((line) => line.trimEnd());
    const hits: number[] = [];
    let matchMode: 'trim-ws' | 'indent-fuzzy' = 'trim-ws';
    for (let i = 0; i <= fileLines.length - winLen; i += 1) {
      if (trimmedOld.every((line, j) => fileLines[i + j]!.trimEnd() === line)) hits.push(i);
    }

    // Tier 3 requires the same column shift on every nonblank line.
    let base = -1;
    let oldWidth = Infinity;
    if (!hits.length) {
      matchMode = 'indent-fuzzy';
      const widths = trimmedOld.map(leadingIndentWidth);
      const bodies = trimmedOld.map((line, j) => {
        if (line && widths[j]! < oldWidth) {
          base = j;
          oldWidth = widths[j]!;
        }
        return line.trimStart();
      });
      if (base >= 0) {
        for (let i = 0; i <= fileLines.length - winLen; i += 1) {
          const shift = leadingIndentWidth(fileLines[i + base]!) - oldWidth;
          const matches = bodies.every((body, j) => {
            const line = fileLines[i + j]!;
            return line.trim() === body && (!body || leadingIndentWidth(line) === widths[j]! + shift);
          });
          if (matches) hits.push(i);
        }
      }
    }

    if (hits.length > 1 && !hunk.replaceAll) {
      return {
        ok: false,
        error: `oldText matched ${hits.length} locations (${matchMode}) in "${relPath}". Include more unique context lines or set replaceAll=true.`,
      };
    }
    if (hits.length) {
      const merged: string[] = [];
      let cursor = 0;
      for (const at of hits) {
        if (at < cursor) continue;
        while (cursor < at) merged.push(fileLines[cursor++]!);
        if (base >= 0) {
          const prefix = leadingIndentPrefix(fileLines[at + base]!);
          const useTabs = blockUsesTabs(fileLines.slice(at, at + winLen));
          for (const line of newLines) merged.push(reindentLine(line, oldWidth, prefix, useTabs));
        } else {
          for (const line of newLines) merged.push(line);
        }
        cursor = at + winLen;
      }
      while (cursor < fileLines.length) merged.push(fileLines[cursor++]!);
      return { ok: true, nextLf: merged.join('\n'), matchMode };
    }
  }

  const closest = findClosestSnippet(fileLines, oldLf);
  return {
    ok: false,
    error: closest
      ? `oldText not found in "${relPath}". Closest surrounding lines:\n${closest}`
      : `oldText not found in "${relPath}".`,
  };
}

/** Applies one or multiple hunks atomically in memory (all succeed or none written). */
export function applySmartEdit(
  prevLf: string,
  relPath: string,
  hunks: WorkspaceEditHunk[],
): { ok: true; nextLf: string } | { ok: false; error: string } {
  if (hunks.length === 0) {
    return { ok: false, error: 'At least one edit hunk is required.' };
  }
  const hasBom = prevLf.startsWith('\uFEFF');
  let working = hasBom ? prevLf.slice(1) : prevLf;
  for (let i = 0; i < hunks.length; i += 1) {
    const rawHunk = hunks[i]!;
    const hunk = hasBom && (rawHunk.oldText.startsWith('\uFEFF') || rawHunk.newText.startsWith('\uFEFF'))
      ? {
          ...rawHunk,
          oldText: rawHunk.oldText.startsWith('\uFEFF') ? rawHunk.oldText.slice(1) : rawHunk.oldText,
          newText: rawHunk.newText.startsWith('\uFEFF') ? rawHunk.newText.slice(1) : rawHunk.newText,
        }
      : rawHunk;
    const res = applySingleSmartHunk(working, relPath, hunk);
    if (!res.ok) {
      return {
        ok: false,
        error: hunks.length > 1 ? `Atomic edit aborted at hunk #${i + 1}/${hunks.length}: ${res.error}` : res.error,
      };
    }
    working = res.nextLf;
  }
  return { ok: true, nextLf: hasBom ? `\uFEFF${working}` : working };
}

/** Fast (<5ms) non-blocking syntax + line-count diagnostic after workspace edits. */
export function checkPostEditSyntaxAndLines(
  relPath: string,
  contentLf: string,
): { syntaxWarning?: string; lineCountWarning?: string } {
  const out: { syntaxWarning?: string; lineCountWarning?: string } = {};
  const linesCount = contentLf.length === 0 ? 0 : contentLf.split('\n').length;
  if (linesCount > 800) {
    out.lineCountWarning = `File "${relPath}" now has ${linesCount} lines (exceeds 800-line hard limit; split into focused modules).`;
  } else if (linesCount > 650) {
    out.lineCountWarning = `File "${relPath}" now has ${linesCount} lines (above 650-line soft warning threshold).`;
  }

  const ext = extname(relPath).toLowerCase();
  if (ext === '.json') {
    try {
      JSON.parse(contentLf.startsWith('\uFEFF') ? contentLf.slice(1) : contentLf);
    } catch (err) {
      out.syntaxWarning = `JSON syntax error in "${relPath}": ${err instanceof Error ? err.message : String(err)}`;
    }
    return out;
  }

  if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
    const ts = tryLoadTypeScript();
    if (ts) {
      try {
        const res = ts.transpileModule(contentLf, {
          fileName: relPath,
          reportDiagnostics: true,
          compilerOptions: {
            target: ts.ScriptTarget.ESNext,
            module: ts.ModuleKind.ESNext,
            ...(ext.endsWith('x') ? { jsx: ts.JsxEmit.ReactJSX } : {}),
          },
        });
        const firstErr = res.diagnostics?.find((d) => d.category === ts.DiagnosticCategory.Error);
        if (firstErr) {
          const msg = ts.flattenDiagnosticMessageText(firstErr.messageText, ' ');
          let loc = '';
          if (firstErr.file && typeof firstErr.start === 'number') {
            const pos = firstErr.file.getLineAndCharacterOfPosition(firstErr.start);
            loc = ` (line ${pos.line + 1}, col ${pos.character + 1})`;
          }
          out.syntaxWarning = `Syntax diagnostic in "${relPath}"${loc}: ${msg}`;
        }
      } catch { /* non-fatal */ }
    }
  }
  return out;
}

const OUTLINE_SYMBOL_LIMIT = 250;

export function extractCodeOutlineFromText(relPath: string, rawContent: string, maxSymbols = OUTLINE_SYMBOL_LIMIT): {
  language: string;
  totalLines: number;
  symbols: CodeOutlineSymbol[];
} {
  const ext = extname(relPath).toLowerCase();
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(ext)) {
    const ts = tryLoadTypeScript();
    if (ts) {
      const lf = toLf(rawContent);
      const lines = lf.length === 0 ? [] : lf.split('\n');
      const language = ext.replace(/^\./, '') || 'text';
      const symbols: CodeOutlineSymbol[] = [];
      const scriptKind =
        ext === '.tsx' ? ts.ScriptKind.TSX
          : ext === '.jsx' ? ts.ScriptKind.JSX
            : ext === '.ts' ? ts.ScriptKind.TS
              : ts.ScriptKind.JS;
      const sf = ts.createSourceFile(relPath, lf, ts.ScriptTarget.Latest, true, scriptKind);
      const isExported = (node: import('typescript').Node): boolean => {
        const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
        return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      };
      const pushNode = (
        name: string,
        kind: CodeOutlineSymbol['kind'],
        node: import('typescript').Node,
        exported: boolean,
      ): void => {
        if (!name || symbols.length >= maxSymbols) return;
        const startPos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        const endPos = sf.getLineAndCharacterOfPosition(node.getEnd());
        const sig = (lines[startPos.line] ?? '').trim().slice(0, 140);
        symbols.push({
          name,
          kind,
          line: startPos.line + 1,
          endLine: endPos.line + 1,
          exported,
          signature: sig,
        });
      };

      for (const stmt of sf.statements) {
        const exp = isExported(stmt);
        if (ts.isFunctionDeclaration(stmt) && stmt.name) {
          pushNode(stmt.name.text, 'function', stmt, exp);
        } else if (ts.isClassDeclaration(stmt) && stmt.name) {
          const className = stmt.name.text;
          pushNode(className, 'class', stmt, exp);
          for (const member of stmt.members) {
            if (ts.isMethodDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
              pushNode(`${className}.${member.name.text}`, 'method', member, exp);
            }
          }
        } else if (ts.isInterfaceDeclaration(stmt)) {
          pushNode(stmt.name.text, 'interface', stmt, exp);
        } else if (ts.isTypeAliasDeclaration(stmt)) {
          pushNode(stmt.name.text, 'type', stmt, exp);
        } else if (ts.isEnumDeclaration(stmt)) {
          pushNode(stmt.name.text, 'enum', stmt, exp);
        } else if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (!ts.isIdentifier(decl.name)) continue;
            const isFnInit = Boolean(
              decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)),
            );
            if (exp || isFnInit) {
              pushNode(decl.name.text, isFnInit ? 'function' : 'const', stmt, exp);
            }
          }
        }
      }
      return { language, totalLines: lines.length, symbols };
    }
  }

  return extractRegexCodeOutline(relPath, rawContent, maxSymbols);
}

interface SymbolOutlineFileStamp {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  dev: number;
}

interface SymbolOutlineCacheEntry {
  stamp: SymbolOutlineFileStamp;
  symbols: CodeOutlineSymbol[];
}

const SYMBOL_OUTLINE_CACHE_MAX_ENTRIES = 2_000;
const SYMBOL_OUTLINE_CACHE = new Map<string, SymbolOutlineCacheEntry>();

function toOutlineFileStamp(st: SymbolOutlineFileStamp): SymbolOutlineFileStamp {
  return {
    size: st.size,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    ino: st.ino,
    dev: st.dev,
  };
}

function isSameOutlineFileStamp(a: SymbolOutlineFileStamp, b: SymbolOutlineFileStamp): boolean {
  return (
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.ino === b.ino &&
    a.dev === b.dev
  );
}

function getCachedOutlineSymbols(absPath: string, stamp: SymbolOutlineFileStamp): CodeOutlineSymbol[] | null {
  const cached = SYMBOL_OUTLINE_CACHE.get(absPath);
  if (!cached) return null;
  if (!isSameOutlineFileStamp(cached.stamp, stamp)) {
    SYMBOL_OUTLINE_CACHE.delete(absPath);
    return null;
  }
  SYMBOL_OUTLINE_CACHE.delete(absPath);
  SYMBOL_OUTLINE_CACHE.set(absPath, cached);
  return cached.symbols;
}

function setCachedOutlineSymbols(absPath: string, stamp: SymbolOutlineFileStamp, symbols: CodeOutlineSymbol[]): void {
  if (SYMBOL_OUTLINE_CACHE.has(absPath)) {
    SYMBOL_OUTLINE_CACHE.delete(absPath);
  } else if (SYMBOL_OUTLINE_CACHE.size >= SYMBOL_OUTLINE_CACHE_MAX_ENTRIES) {
    const oldest = SYMBOL_OUTLINE_CACHE.keys().next().value;
    if (oldest !== undefined) SYMBOL_OUTLINE_CACHE.delete(oldest);
  }
  SYMBOL_OUTLINE_CACHE.set(absPath, { stamp, symbols });
}

export async function searchWorkspaceSymbols(params: {
  rootDir: string;
  relPaths: string[];
  query: string;
  maxResults?: number;
  signal?: AbortSignal;
}): Promise<{ hits: SymbolSearchHit[]; truncated: boolean }> {
  const cap = Math.max(1, Math.min(200, Math.floor(params.maxResults ?? 40)));
  const lowerQ = params.query.trim().toLowerCase();
  const queryTokens = splitSymbolQueryTokens(params.query);
  if (!lowerQ || queryTokens.length === 0) return { hits: [], truncated: false };

  const codePaths = params.relPaths.filter((p) => isCodeOutlinePath(p));
  const hits: SymbolSearchHit[] = [];
  let truncated = false;
  const BATCH = 20;

  for (let base = 0; base < codePaths.length && !truncated; base += BATCH) {
    if (params.signal?.aborted) break;
    const slice = codePaths.slice(base, base + BATCH);
    const loaded = await Promise.all(
      slice.map(async (relPath) => {
        if (params.signal?.aborted) return null;
        const full = resolve(params.rootDir, relPath);
        try {
          const stBefore = await stat(full);
          if (!stBefore.isFile() || stBefore.size === 0 || stBefore.size > 512 * 1024) {
            SYMBOL_OUTLINE_CACHE.delete(full);
            return null;
          }
          const stampBefore = toOutlineFileStamp(stBefore);
          const cachedSymbols = getCachedOutlineSymbols(full, stampBefore);
          if (cachedSymbols) {
            return { relPath, symbols: cachedSymbols };
          }
          const raw = await readFile(full, { encoding: 'utf8', signal: params.signal });
          if (!matchesSymbolQueryPrefilter(raw, queryTokens)) return null;
          let cacheStamp: SymbolOutlineFileStamp | null = null;
          try {
            const stAfter = await stat(full);
            if (stAfter.isFile() && stAfter.size > 0 && stAfter.size <= 512 * 1024) {
              const stampAfter = toOutlineFileStamp(stAfter);
              if (isSameOutlineFileStamp(stampBefore, stampAfter)) {
                cacheStamp = stampAfter;
              }
            }
          } catch {
            // File disappeared concurrently; return parsed symbols without caching.
          }
          if (!cacheStamp) {
            SYMBOL_OUTLINE_CACHE.delete(full);
          }
          return { relPath, full, cacheStamp, raw };
        } catch {
          SYMBOL_OUTLINE_CACHE.delete(full);
          return null;
        }
      }),
    );
    for (const item of loaded) {
      if (params.signal?.aborted) break;
      if (!item) continue;
      let symbols: CodeOutlineSymbol[];
      if (item.symbols) {
        symbols = item.symbols;
      } else {
        // Search all declarations in the bounded file, but cache only complete outlines that fit.
        symbols = extractCodeOutlineFromText(item.relPath, item.raw, Infinity).symbols;
        if (item.cacheStamp && symbols.length <= OUTLINE_SYMBOL_LIMIT) {
          setCachedOutlineSymbols(item.full, item.cacheStamp, symbols);
        }
      }
      for (const sym of symbols) {
        if (sym.name.toLowerCase().includes(lowerQ)) {
          hits.push({
            path: item.relPath,
            name: sym.name,
            kind: sym.kind,
            line: sym.line,
            exported: sym.exported,
            signature: sym.signature,
          });
          if (hits.length >= cap) {
            truncated = true;
            break;
          }
        }
      }
      if (truncated) break;
    }
    if (!truncated && base + BATCH < codePaths.length) {
      await new Promise<void>((r) => setImmediate(r));
    }
  }
  return { hits, truncated };
}
