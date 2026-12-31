/**
 * Isomorphic Regex Code Outline Extraction & Dotted-Token Symbol Prefilter (`code-outline.ts`).
 * Browser & Node isomorphic TypeScript (zero `node:*` or DOM imports).
 * Author: Tanner
 */
import type { CodeOutlineSymbol } from '@osmat/protocol';

export interface CodeOutlineResult {
  language: string;
  totalLines: number;
  symbols: CodeOutlineSymbol[];
}

const CODE_OUTLINE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|kt|java|go)$/i;

const RUST_LINE_RE =
  /^\s*(pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const)\s+)*(fn|struct|enum|trait|type|const|impl)(?:\s*<[^>]*>)?\s+([A-Za-z_][A-Za-z0-9_]*)/;

const PYTHON_LINE_RE = /^([ \t]*)(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/;

const GO_FUNC_RE = /^\s*func\s+(\([^)]*\)\s+)?([A-Za-z_][A-Za-z0-9_]*)/;
const GO_DECL_RE = /^\s*(type|const)\s+([A-Za-z_][A-Za-z0-9_]*)/;

const KT_JAVA_LINE_RE =
  /^\s*((?:(?:public|private|protected|internal|override|open|abstract|final|static|sealed|data|inner|inline|operator|infix|tailrec|suspend|companion|annotation)\s+)*)(fun|enum\s+class|class|interface|enum|object)\s+(?:<[^>]*>\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\??\.([A-Za-z_][A-Za-z0-9_]*)(?=\s*\())?/;

const TS_JS_LINE_RE =
  /^\s*(export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function|class|interface|type|enum|const)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;

function toLf(raw: string): string {
  return raw.indexOf('\r') === -1 ? raw : raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function extractExtension(filePath: string): string {
  const slashIdx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  const base = slashIdx === -1 ? filePath : filePath.slice(slashIdx + 1);
  const dotIdx = base.lastIndexOf('.');
  return dotIdx <= 0 ? '' : base.slice(dotIdx).toLowerCase();
}

export function isCodeOutlinePath(filePath: string): boolean {
  return CODE_OUTLINE_EXT_RE.test(filePath);
}

/** Splits a symbol query on `.` into lowercased non-empty segments for file prefiltering. */
export function splitSymbolQueryTokens(query: string): string[] {
  const lowerQ = query.trim().toLowerCase();
  if (!lowerQ) return [];
  const parts = lowerQ
    .split('.')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts : [lowerQ];
}

/** Returns true when `rawText` (lowercased) contains every non-empty dotted query token. */
export function matchesSymbolQueryPrefilter(
  rawText: string,
  queryOrTokens: string | readonly string[],
): boolean {
  const tokens = typeof queryOrTokens === 'string' ? splitSymbolQueryTokens(queryOrTokens) : queryOrTokens;
  if (tokens.length === 0) return false;
  const lowerText = rawText.toLowerCase();
  for (let i = 0; i < tokens.length; i += 1) {
    if (!lowerText.includes(tokens[i]!)) return false;
  }
  return true;
}

type LineExtractor = (line: string) => { name: string; kind: CodeOutlineSymbol['kind']; exported: boolean } | null;

function resolveLineExtractor(ext: string): LineExtractor | null {
  if (ext === '.rs') {
    return (line) => {
      const m = RUST_LINE_RE.exec(line);
      if (!m) return null;
      const rawKind = m[2]!;
      return {
        name: m[3]!,
        kind: rawKind === 'fn' ? 'function' : (rawKind as CodeOutlineSymbol['kind']),
        exported: Boolean(m[1] && m[1].trim().length > 0),
      };
    };
  }
  if (ext === '.py') {
    return (line) => {
      const m = PYTHON_LINE_RE.exec(line);
      if (!m) return null;
      const indent = m[1] ?? '';
      const name = m[3]!;
      return {
        name,
        kind: m[2] === 'def' ? 'function' : 'class',
        exported: indent.length === 0 && !name.startsWith('_'),
      };
    };
  }
  if (ext === '.go') {
    return (line) => {
      const fnMatch = GO_FUNC_RE.exec(line);
      if (fnMatch) {
        const name = fnMatch[2]!;
        return {
          name,
          kind: fnMatch[1] ? 'method' : 'function',
          exported: /^[A-Z]/.test(name),
        };
      }
      const declMatch = GO_DECL_RE.exec(line);
      if (!declMatch) return null;
      const name = declMatch[2]!;
      return {
        name,
        kind: declMatch[1] as 'type' | 'const',
        exported: /^[A-Z]/.test(name),
      };
    };
  }
  if (ext === '.kt' || ext === '.java') {
    return (line) => {
      const m = KT_JAVA_LINE_RE.exec(line);
      if (!m) return null;
      const mods = m[1] ?? '';
      const rawKind = m[2]!;
      const kind: CodeOutlineSymbol['kind'] =
        rawKind === 'fun'
          ? 'function'
          : rawKind === 'object'
            ? 'class'
            : rawKind.startsWith('enum')
              ? 'enum'
              : (rawKind as CodeOutlineSymbol['kind']);
      return {
        name: ext === '.kt' && rawKind === 'fun' && m[4] ? m[4] : m[3]!,
        kind,
        exported: !/\b(?:private|internal)\b/.test(mods),
      };
    };
  }
  if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
    return (line) => {
      const m = TS_JS_LINE_RE.exec(line);
      if (!m) return null;
      return {
        name: m[3]!,
        kind: m[2] as CodeOutlineSymbol['kind'],
        exported: Boolean(m[1] && m[1].trim().length > 0),
      };
    };
  }
  return null;
}

export function extractRegexCodeOutline(
  filePath: string,
  rawContent: string,
  maxSymbols = 250,
): CodeOutlineResult {
  const lf = toLf(rawContent);
  const lines = lf.length === 0 ? [] : lf.split('\n');
  const ext = extractExtension(filePath);
  const language = ext.replace(/^\./, '') || 'text';
  const symbols: CodeOutlineSymbol[] = [];
  const extractLine = resolveLineExtractor(ext);
  if (extractLine) {
    for (let i = 0; i < lines.length && symbols.length < maxSymbols; i += 1) {
      const line = lines[i]!;
      const hit = extractLine(line);
      if (!hit) continue;
      symbols.push({
        name: hit.name,
        kind: hit.kind,
        line: i + 1,
        exported: hit.exported,
        signature: line.trim().slice(0, 140),
      });
    }
  }
  return { language, totalLines: lines.length, symbols };
}
