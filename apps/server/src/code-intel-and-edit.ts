/**
 * Server-Side Fuzzy Multi-Hunk Edit Engine, Content-Hash Read Tokens, Post-Edit Syntax/Line Checks,
 * and AST `code_outline` / `symbol_search` (`code-intel-and-edit.ts`).
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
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

function stripLeadingIndentColumns(line: string, cols: number): string {
  let removed = 0;
  let idx = 0;
  while (idx < line.length && removed < cols) {
    const ch = line.charCodeAt(idx);
    if (ch === 32) { removed += 1; idx += 1; }
    else if (ch === 9) { removed += 2; idx += 1; }
    else break;
  }
  return line.slice(idx);
}

function trimTrailingIndentColumns(prefix: string, cols: number): string {
  if (cols <= 0 || prefix.length === 0) return prefix;
  let removed = 0;
  let end = prefix.length;
  while (end > 0 && removed < cols) {
    const ch = prefix.charCodeAt(end - 1);
    removed += ch === 9 ? 2 : 1;
    end -= 1;
  }
  return prefix.slice(0, end);
}

function findMinIndentPrefix(lines: string[]): string {
  let basePrefix = '';
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const w = leadingIndentWidth(line);
    if (w < minIndent) {
      minIndent = w;
      basePrefix = leadingIndentPrefix(line);
    }
  }
  return basePrefix;
}

function reindentRelativeLines(newLines: string[], oldMinIndent: number, basePrefix: string): string[] {
  return newLines.map((line) => {
    if (line.trim().length === 0) return '';
    const lineIndent = leadingIndentWidth(line);
    if (lineIndent >= oldMinIndent) {
      return `${basePrefix}${stripLeadingIndentColumns(line, oldMinIndent)}`;
    }
    const trimmedPrefix = trimTrailingIndentColumns(basePrefix, oldMinIndent - lineIndent);
    const content = line.slice(leadingIndentPrefix(line).length);
    return `${trimmedPrefix}${content}`;
  });
}

function selectNonOverlappingHits(hits: number[], winLen: number): number[] {
  const selected: number[] = [];
  let nextAllowed = 0;
  for (const at of hits) {
    if (at >= nextAllowed) {
      selected.push(at);
      nextAllowed = at + winLen;
    }
  }
  return selected;
}

function dedentLines(lines: string[]): { dedented: string[]; minIndent: number } {
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    minIndent = Math.min(minIndent, leadingIndentWidth(line));
  }
  if (!Number.isFinite(minIndent)) minIndent = 0;
  const dedented = lines.map((line) => (
    line.trim().length === 0 ? '' : stripLeadingIndentColumns(line, minIndent).trimEnd()
  ));
  return { dedented, minIndent };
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
    const secondIdx = currentLf.indexOf(oldLf, exactIdx + oldLf.length);
    if (secondIdx !== -1 && !hunk.replaceAll) {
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

  // Tier 2: Line-wise trailing-whitespace-insensitive match
  if (winLen > 0 && winLen <= fileLines.length) {
    const trimmedOld = oldLines.map((l) => l.trimEnd());
    const hits: number[] = [];
    for (let i = 0; i <= fileLines.length - winLen; i += 1) {
      let ok = true;
      for (let j = 0; j < winLen; j += 1) {
        if (fileLines[i + j]!.trimEnd() !== trimmedOld[j]) {
          ok = false;
          break;
        }
      }
      if (ok) hits.push(i);
    }
    if (hits.length === 1 || (hits.length > 1 && hunk.replaceAll)) {
      const selected = hits.length === 1 ? hits : selectNonOverlappingHits(hits, winLen);
      const merged: string[] = [];
      let cursor = 0;
      for (const at of selected) {
        merged.push(...fileLines.slice(cursor, at), ...newLines);
        cursor = at + winLen;
      }
      merged.push(...fileLines.slice(cursor));
      return { ok: true, nextLf: merged.join('\n'), matchMode: 'trim-ws' };
    }
    if (hits.length > 1) {
      return {
        ok: false,
        error: `oldText matched ${hits.length} locations (trailing-whitespace match) in "${relPath}". Include more unique context lines or set replaceAll=true.`,
      };
    }

    // Tier 3: Relative-indentation-normalized match (re-indents newText relative to oldText and each target slice)
    const { dedented: dedOld, minIndent: oldMinIndent } = dedentLines(oldLines);
    if (dedOld.some((l) => l.length > 0)) {
      const indentHits: number[] = [];
      for (let i = 0; i <= fileLines.length - winLen; i += 1) {
        const slice = fileLines.slice(i, i + winLen);
        const { dedented: dedCand } = dedentLines(slice);
        let ok = true;
        for (let j = 0; j < winLen; j += 1) {
          if (dedCand[j] !== dedOld[j]) {
            ok = false;
            break;
          }
        }
        if (ok) indentHits.push(i);
      }
      if (indentHits.length === 1 || (indentHits.length > 1 && hunk.replaceAll)) {
        const selected = indentHits.length === 1 ? indentHits : selectNonOverlappingHits(indentHits, winLen);
        const merged: string[] = [];
        let cursor = 0;
        for (const at of selected) {
          const targetSlice = fileLines.slice(at, at + winLen);
          const basePrefix = findMinIndentPrefix(targetSlice);
          const reindented = reindentRelativeLines(newLines, oldMinIndent, basePrefix);
          merged.push(...fileLines.slice(cursor, at), ...reindented);
          cursor = at + winLen;
        }
        merged.push(...fileLines.slice(cursor));
        return { ok: true, nextLf: merged.join('\n'), matchMode: 'indent-fuzzy' };
      }
      if (indentHits.length > 1) {
        return {
          ok: false,
          error: `oldText matched ${indentHits.length} locations (indent-normalized) in "${relPath}". Include more unique context lines or set replaceAll=true.`,
        };
      }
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
  let working = prevLf;
  for (let i = 0; i < hunks.length; i += 1) {
    const res = applySingleSmartHunk(working, relPath, hunks[i]!);
    if (!res.ok) {
      return {
        ok: false,
        error: hunks.length > 1 ? `Atomic edit aborted at hunk #${i + 1}/${hunks.length}: ${res.error}` : res.error,
      };
    }
    working = res.nextLf;
  }
  return { ok: true, nextLf: working };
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
      JSON.parse(contentLf);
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
            jsx: ext.endsWith('x') ? ts.JsxEmit.ReactJSX : ts.JsxEmit.None,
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

const REGEX_SYMBOL_PATTERNS: Array<{ exts: RegExp; re: RegExp; mapKind: (k: string) => CodeOutlineSymbol['kind'] }> = [
  {
    exts: /\.(?:rs)$/i,
    re: /^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|type|const)\s+([A-Za-z_][A-Za-z0-9_]*)/,
    mapKind: (k) => (k === 'fn' ? 'function' : (k as CodeOutlineSymbol['kind'])),
  },
  {
    exts: /\.(?:py)$/i,
    re: /^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/,
    mapKind: (k) => (k === 'def' ? 'function' : 'class'),
  },
  {
    exts: /\.(?:kt|java|go)$/i,
    re: /^\s*(public\s+|export\s+)?(?:suspend\s+)?(fun|func|class|interface|enum|type|object)\s+([A-Za-z_][A-Za-z0-9_]*)/,
    mapKind: (k) => (k === 'fun' || k === 'func' ? 'function' : k === 'object' ? 'class' : (k as CodeOutlineSymbol['kind'])),
  },
  {
    exts: /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i,
    re: /^\s*(export\s+(?:default\s+)?)?(?:async\s+)?(function|class|interface|type|enum|const)\s+([A-Za-z_$][A-Za-z0-9_$]*)/,
    mapKind: (k) => k as CodeOutlineSymbol['kind'],
  },
];

export function extractCodeOutlineFromText(relPath: string, rawContent: string): {
  language: string;
  totalLines: number;
  symbols: CodeOutlineSymbol[];
} {
  const lf = toLf(rawContent);
  const lines = lf.length === 0 ? [] : lf.split('\n');
  const ext = extname(relPath).toLowerCase();
  const language = ext.replace(/^\./, '') || 'text';
  const symbols: CodeOutlineSymbol[] = [];

  if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(ext)) {
    const ts = tryLoadTypeScript();
    if (ts) {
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
        if (!name || symbols.length >= 250) return;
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

  const rule = REGEX_SYMBOL_PATTERNS.find((r) => r.exts.test(ext));
  if (rule) {
    for (let i = 0; i < lines.length && symbols.length < 250; i += 1) {
      const line = lines[i]!;
      const m = rule.re.exec(line);
      if (!m) continue;
      const exported = Boolean(m[1] && m[1].trim().length > 0);
      const kind = rule.mapKind(m[2]!);
      const name = m[3]!;
      symbols.push({ name, kind, line: i + 1, exported, signature: line.trim().slice(0, 140) });
    }
  }
  return { language, totalLines: lines.length, symbols };
}

const CODE_FILE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.rs', '.py', '.kt', '.java', '.go']);

export async function searchWorkspaceSymbols(params: {
  rootDir: string;
  relPaths: string[];
  query: string;
  maxResults?: number;
  signal?: AbortSignal;
}): Promise<{ hits: SymbolSearchHit[]; truncated: boolean }> {
  const cap = Math.max(1, Math.min(200, Math.floor(params.maxResults ?? 40)));
  const lowerQ = params.query.trim().toLowerCase();
  if (!lowerQ) return { hits: [], truncated: false };

  const codePaths = params.relPaths.filter((p) => CODE_FILE_EXTS.has(extname(p).toLowerCase()));
  const hits: SymbolSearchHit[] = [];
  let truncated = false;
  const BATCH = 20;

  for (let base = 0; base < codePaths.length && !truncated; base += BATCH) {
    if (params.signal?.aborted) break;
    const slice = codePaths.slice(base, base + BATCH);
    const loaded = await Promise.all(
      slice.map(async (relPath) => {
        if (params.signal?.aborted) return null;
        const full = join(params.rootDir, relPath);
        try {
          const st = await stat(full);
          if (!st.isFile() || st.size === 0 || st.size > 512 * 1024) return null;
          const raw = await readFile(full, 'utf8');
          if (!raw.toLowerCase().includes(lowerQ)) return null;
          return { relPath, raw };
        } catch {
          return null;
        }
      }),
    );
    for (const item of loaded) {
      if (params.signal?.aborted) break;
      if (!item) continue;
      const outline = extractCodeOutlineFromText(item.relPath, item.raw);
      for (const sym of outline.symbols) {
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
