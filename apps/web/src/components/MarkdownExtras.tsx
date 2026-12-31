/**
 * Osmat v2.6.9 — Enhanced Markdown Helpers (`MarkdownExtras.tsx`).
 * Provides:
 * - Backtick-safe GFM table cell splitting & 1+-dash separator detection
 * - Recursive nested/mixed list tree renderer (`<ol start>`, `1)`, multi-level tasks)
 * - Lightweight zero-dependency syntax tokenizer for fenced code blocks
 * - Safe image component with lazy loading and graceful fallback
 * Author: Tanner
 */
import { useEffect, useState, type ReactNode } from 'react';
import { closesMarkdownFence, findClosingFenceEnd, isValidFenceInfoString, normalizeLatexDelimiters } from './MarkdownMath';

export { isValidFenceInfoString };

export interface MarkdownBlockSplitResult {
  blocks: string[];
  settledOffset: number;
  settledCount: number;
}

const BLOCK_LIST_START_RE = /^(?:[-*+]|\d+[.)])\s+/;
const BLOCK_HEADING_OR_HR_RE = /^(?:#{1,6}\s+|(?:---|\*\*\*|___)\s*$)/;
const BLOCK_SETEXT_H1_RE = /^={3,}\s*$/;
const BLOCK_DETAILS_OPEN_RE = /^<details(?:\s[^>]*)?>(?:\s*<summary(?:\s[^>]*)?>[\s\S]*?<\/summary>.*|[\s\S]*<\/details>)?$/i;
const BLOCK_DETAILS_INLINE_CLOSE_RE = /<\/details>$/i;
const BLOCK_DETAILS_CLOSE_RE = /^<\/details>\s*$/i;

export function expandMarkdownIndent(prefix: string): string {
  if (!prefix.includes('\t')) return prefix;
  let expanded = '';
  for (const char of prefix) expanded += char === '\t' ? ' '.repeat(4 - expanded.length % 4) : char;
  return expanded;
}

export function openingMarkdownFence(line: string): string | null {
  const marker = /^(?:`{3,}|~{3,})/.exec(line)?.[0];
  return marker && isValidFenceInfoString(marker[0]!, line.slice(marker.length)) ? marker : null;
}

export function normalizeMarkdownLineEndings(raw: string): string {
  return raw.indexOf('\r') === -1 ? raw : raw.replace(/\r\n?/g, '\n');
}

/**
 * Finds the character offset of the first unclosed `\[` display math opener outside
 * fenced code blocks and inline code spans, mirroring `normalizeLatexDelimiters`.
 * Returns `-1` when no unclosed `\[` exists.
 */
function findUnclosedBracketMathOffset(markdown: string): number {
  if (!markdown.includes('\\[')) return -1;
  const len = markdown.length;
  let i = 0;
  let atLineStart = true;

  while (i < len) {
    if (atLineStart) {
      let ws = i;
      while (ws < len && (markdown[ws] === ' ' || markdown[ws] === '\t')) ws += 1;
      const ch = markdown[ws];
      if (ch === '`' || ch === '~') {
        let run = ws;
        while (run < len && markdown[run] === ch) run += 1;
        const fenceLen = run - ws;
        if (fenceLen >= 3) {
          const nl = markdown.indexOf('\n', run);
          const openLineEnd = nl === -1 ? len : nl;
          if (isValidFenceInfoString(ch, markdown.slice(run, openLineEnd))) {
            if (nl === -1) return -1;
            const endPos = findClosingFenceEnd(markdown, nl + 1, ch.repeat(fenceLen));
            if (endPos === -1) return -1;
            i = endPos;
            atLineStart = true;
            continue;
          }
        }
      }
    }

    const ch = markdown[i]!;
    if (ch === '`') {
      let ticks = 1;
      while (i + ticks < len && markdown[i + ticks] === '`') ticks += 1;
      const delim = '`'.repeat(ticks);
      const close = markdown.indexOf(delim, i + ticks);
      if (close !== -1) {
        i = close + ticks;
        atLineStart = false;
        continue;
      }
    }

    if (ch === '\\' && i + 1 < len && markdown[i + 1] === '[') {
      if (markdown.indexOf('\\]', i + 2) === -1) {
        return i;
      }
    }

    atLineStart = ch === '\n';
    i += 1;
  }
  return -1;
}

function findClosingBackticksEnd(str: string, fromIndex: number, tickLen: number): number {
  let j = fromIndex;
  while (j < str.length) {
    if (str[j] === '`') {
      let k = j;
      while (k < str.length && str[k] === '`') k += 1;
      if (k - j === tickLen) return k;
      j = k;
    } else {
      j += 1;
    }
  }
  return -1;
}

function advanceHtmlCommentState(line: string, inComment: boolean): boolean {
  if (!inComment && !line.includes('<!--')) return false;
  let active = inComment;
  let i = 0;
  while (i < line.length) {
    if (active) {
      const closeIdx = line.indexOf('-->', i);
      if (closeIdx === -1) return true;
      active = false;
      i = closeIdx + 3;
      continue;
    }
    if (line[i] === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (line[i] === '`') {
      let run = 1;
      while (i + run < line.length && line[i + run] === '`') run += 1;
      const closeEnd = findClosingBackticksEnd(line, i + run, run);
      i = closeEnd !== -1 ? closeEnd : i + run;
      continue;
    }
    if (line.startsWith('<!--', i)) {
      active = true;
      i += 4;
      continue;
    }
    i += 1;
  }
  return active;
}

/**
 * Splits Markdown into top-level blocks while tracking the exact character offset (`settledOffset`)
 * and block index (`settledCount`) of the last definitively closed top-level block.
 * Supports zero-blank-line transitions (paragraph -> list / blockquote / GFM table / `<details>` / Setext H1)
 * while guaranteeing 100% character-by-character parity with incremental streaming cache.
 */
export function splitMarkdownBlocksWithSettleOffset(
  raw: string,
  alreadyNormalized = false,
): MarkdownBlockSplitResult {
  const normalized = alreadyNormalized
    ? raw
    : normalizeLatexDelimiters(normalizeMarkdownLineEndings(raw));
  if (!normalized.trim()) {
    return { blocks: [], settledOffset: 0, settledCount: 0 };
  }
  const unclosedBracketMathOffset = findUnclosedBracketMathOffset(normalized);
  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let buf: string[] = [];
  let bufKind: 'none' | 'para' | 'list' | 'quote' | 'table' = 'none';
  let listIndent = 0;
  let listContentIndent = 0;
  let fenceMarker: string | null = null;
  let inMathBlock = false;
  let inHtmlComment = false;
  let detailsDepth = 0;
  let detailsFenceMarker: string | null = null;
  let detailsInHtmlComment = false;
  let cursor = 0;
  let settledOffset = 0;
  let settledCount = 0;

  const markSettled = (offset: number) => {
    if (unclosedBracketMathOffset === -1 || offset <= unclosedBracketMathOffset) {
      settledOffset = offset;
      settledCount = blocks.length;
    }
  };

  const flush = () => {
    if (buf.length > 0) {
      const joined = fenceMarker ? buf.join('\n') : buf.join('\n').trimEnd();
      if (joined.trim()) blocks.push(joined);
      buf = [];
    }
    bufKind = 'none';
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const hasNewline = i < lines.length - 1;
    const nextCursor = cursor + line.length + (hasNewline ? 1 : 0);
    const trimmed = line.trimStart();
    const lineTrimmed = line.trim();
    const openingFence = openingMarkdownFence(trimmed);

    if (fenceMarker) {
      buf.push(line);
      if (closesMarkdownFence(line, fenceMarker)) {
        fenceMarker = null;
        flush();
        if (hasNewline) markSettled(nextCursor);
      }
      cursor = nextCursor;
      continue;
    }

    if (detailsDepth > 0) {
      buf.push(line);
      if (detailsFenceMarker) {
        if (closesMarkdownFence(line, detailsFenceMarker)) detailsFenceMarker = null;
      } else if (detailsInHtmlComment) {
        detailsInHtmlComment = advanceHtmlCommentState(lineTrimmed, true);
      } else if (openingFence) {
        detailsFenceMarker = openingFence;
      } else if (BLOCK_DETAILS_OPEN_RE.test(lineTrimmed)) {
        if (!BLOCK_DETAILS_INLINE_CLOSE_RE.test(lineTrimmed)) {
          detailsDepth += 1;
          detailsInHtmlComment = advanceHtmlCommentState(lineTrimmed, false);
        }
      } else if (BLOCK_DETAILS_CLOSE_RE.test(lineTrimmed)) {
        detailsDepth -= 1;
        if (detailsDepth === 0) {
          flush();
          if (hasNewline) markSettled(nextCursor);
        }
      } else {
        detailsInHtmlComment = advanceHtmlCommentState(lineTrimmed, false);
      }
      cursor = nextCursor;
      continue;
    }

    if (inMathBlock) {
      buf.push(line);
      if (
        lineTrimmed === '$$' ||
        (lineTrimmed.endsWith('$$') && lineTrimmed.length > 2 && !lineTrimmed.startsWith('$$'))
      ) {
        inMathBlock = false;
        flush();
        if (hasNewline) markSettled(nextCursor);
      }
      cursor = nextCursor;
      continue;
    }

    if (inHtmlComment) {
      if (lineTrimmed.includes('-->')) {
        inHtmlComment = false;
        if (hasNewline) markSettled(nextCursor);
      }
      cursor = nextCursor;
      continue;
    }

    if (openingFence) {
      flush();
      if (hasNewline && blocks.length > settledCount) markSettled(cursor);
      fenceMarker = openingFence;
      buf.push(line);
      cursor = nextCursor;
      continue;
    }

    if (
      lineTrimmed.startsWith('$$') &&
      lineTrimmed.endsWith('$$') &&
      lineTrimmed.length >= 5 &&
      !lineTrimmed.slice(2, -2).includes('$$')
    ) {
      flush();
      blocks.push(lineTrimmed);
      if (hasNewline) markSettled(nextCursor);
      cursor = nextCursor;
      continue;
    }

    if (
      lineTrimmed === '$$' ||
      (lineTrimmed.startsWith('$$') && lineTrimmed.length > 2 && !lineTrimmed.slice(2).includes('$$'))
    ) {
      flush();
      if (hasNewline && blocks.length > settledCount) markSettled(cursor);
      inMathBlock = true;
      buf.push(line);
      cursor = nextCursor;
      continue;
    }

    if (lineTrimmed.startsWith('<!--')) {
      flush();
      if (lineTrimmed.endsWith('-->') && lineTrimmed.length >= 7) {
        if (hasNewline) markSettled(nextCursor);
        cursor = nextCursor;
        continue;
      }
      if (!lineTrimmed.includes('-->')) {
        inHtmlComment = true;
        cursor = nextCursor;
        continue;
      }
    }

    if (BLOCK_DETAILS_OPEN_RE.test(lineTrimmed)) {
      flush();
      if (hasNewline && blocks.length > settledCount) markSettled(cursor);
      buf.push(line);
      if (BLOCK_DETAILS_INLINE_CLOSE_RE.test(lineTrimmed)) {
        flush();
        if (hasNewline) markSettled(nextCursor);
      } else {
        detailsDepth = 1;
        detailsInHtmlComment = advanceHtmlCommentState(lineTrimmed, false);
      }
      cursor = nextCursor;
      continue;
    }

    if (!lineTrimmed) {
      if (bufKind === 'list') {
        buf.push(line);
      } else {
        flush();
        if (hasNewline) markSettled(nextCursor);
      }
      cursor = nextCursor;
      continue;
    }

    if (bufKind === 'para' && buf.length === 1 && BLOCK_SETEXT_H1_RE.test(trimmed)) {
      const headingText = buf[0]!.trim();
      buf = [];
      bufKind = 'none';
      if (headingText) blocks.push(`# ${headingText}`);
      if (hasNewline) markSettled(nextCursor);
      cursor = nextCursor;
      continue;
    }

    // A recognized table header commits its next line as the delimiter, not a list item or rule.
    if (bufKind === 'table' && buf.length === 1) {
      buf.push(line);
      cursor = nextCursor;
      continue;
    }

    if (BLOCK_HEADING_OR_HR_RE.test(trimmed)) {
      flush();
      blocks.push(line.trim());
      if (hasNewline) markSettled(nextCursor);
      cursor = nextCursor;
      continue;
    }

    const isQuote = trimmed.startsWith('>');
    const marker = BLOCK_LIST_START_RE.exec(trimmed)?.[0];
    const isList = Boolean(marker);
    const prefix = line.slice(0, line.length - trimmed.length);
    const indent = expandMarkdownIndent(prefix).length;
    const afterListBlank = bufKind === 'list' && !buf.at(-1)?.trim();
    const looseSibling = afterListBlank && isList && indent <= 3 && indent < listContentIndent;
    const isIndented = line.startsWith('  ') || line.startsWith('\t');
    const nextLine = lines[i + 1];
    const startsTable = nextLine !== undefined && isGfmTableHeader(line, nextLine);

    if (bufKind === 'table' && (!line.includes('|') || isQuote || isList)) {
      flush();
    } else if (bufKind === 'quote' && !isQuote) {
      flush();
    } else if (afterListBlank) {
      if (indent < listContentIndent && !looseSibling) flush();
    } else if (bufKind === 'list' && !isList && !isIndented && (isQuote || startsTable)) {
      flush();
    } else if (bufKind === 'para' && (isQuote || isList || startsTable)) {
      flush();
    }

    if (bufKind === 'none') {
      if (startsTable) bufKind = 'table';
      else if (isQuote) bufKind = 'quote';
      else if (isList) bufKind = 'list';
      else bufKind = 'para';
    }

    if (bufKind === 'list' && marker && (!buf.length || indent <= listIndent || looseSibling)) {
      listIndent = indent;
      listContentIndent = expandMarkdownIndent(prefix + marker).length;
    }
    buf.push(line);
    cursor = nextCursor;
  }

  flush();
  return { blocks, settledOffset, settledCount };
}

export function splitMarkdownBlocks(raw: string): string[] {
  return splitMarkdownBlocksWithSettleOffset(raw).blocks;
}

export const EXTENDED_LANG_LABELS: Record<string, string> = {
  ts: 'TypeScript', typescript: 'TypeScript', tsx: 'TSX',
  js: 'JavaScript', javascript: 'JavaScript', jsx: 'JSX', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', python: 'Python', rs: 'Rust', rust: 'Rust', kt: 'Kotlin', kotlin: 'Kotlin', kts: 'Kotlin',
  sh: 'Shell', bash: 'Bash', zsh: 'Shell', shell: 'Shell', fish: 'Shell',
  ps1: 'PowerShell', powershell: 'PowerShell', pwsh: 'PowerShell', bat: 'Batch', cmd: 'CMD',
  json: 'JSON', jsonc: 'JSONC', json5: 'JSON5', yaml: 'YAML', yml: 'YAML', toml: 'TOML', ini: 'INI', env: 'ENV',
  md: 'Markdown', markdown: 'Markdown', mdx: 'MDX',
  html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'SCSS', less: 'Less', svg: 'SVG', xml: 'XML',
  sql: 'SQL', sqlite: 'SQL', postgres: 'SQL', mysql: 'SQL', graphql: 'GraphQL', gql: 'GraphQL',
  diff: 'Diff', patch: 'Diff', go: 'Go', java: 'Java', c: 'C', h: 'C', cpp: 'C++', cc: 'C++', cxx: 'C++', hpp: 'C++',
  cs: 'C#', csharp: 'C#', swift: 'Swift', dart: 'Dart', php: 'PHP', rb: 'Ruby', ruby: 'Ruby', lua: 'Lua', zig: 'Zig',
  dockerfile: 'Dockerfile', docker: 'Dockerfile', makefile: 'Makefile', make: 'Makefile',
  nginx: 'Nginx', proto: 'Protobuf', protobuf: 'Protobuf', http: 'HTTP',
  vue: 'Vue', svelte: 'Svelte', latex: 'LaTeX', tex: 'LaTeX', mermaid: 'Mermaid', csv: 'CSV', tsv: 'TSV',
  txt: 'Text', text: 'Text', plaintext: 'Text',
};

/** Splits a GFM table row while preserving `\|` escapes and pipes inside inline backtick code spans. */
export function splitTableCells(row: string): string[] {
  const trimmed = row.trim();
  const start = trimmed.startsWith('|') ? 1 : 0;
  let end = trimmed.length;
  if (end > start && trimmed[end - 1] === '|') {
    let slashes = 0;
    for (let k = end - 2; k >= start && trimmed[k] === '\\'; k -= 1) slashes += 1;
    if (slashes % 2 === 0) end -= 1;
  }
  const clean = trimmed.slice(start, end);
  const cells: string[] = [];
  let cur = '';
  let inTickLen = 0;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    if (ch === '\\') {
      let slashes = 1;
      while (i + slashes < clean.length && clean[i + slashes] === '\\') slashes += 1;
      const nextCh = clean[i + slashes];
      if (nextCh === '|') {
        if (slashes % 2 === 1) {
          cur += `${'\\'.repeat(slashes - 1)}|`;
        } else if (inTickLen === 0) {
          cur += '\\'.repeat(slashes);
          cells.push(cur.trim());
          cur = '';
        } else {
          cur += `${'\\'.repeat(slashes)}|`;
        }
        i += slashes;
        continue;
      }
      if (nextCh === '`' && inTickLen === 0 && slashes % 2 === 1) {
        cur += clean.slice(i, i + slashes + 1);
        i += slashes;
        continue;
      }
      cur += '\\'.repeat(slashes);
      i += slashes - 1;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (i + run < clean.length && clean[i + run] === '`') run += 1;
      if (inTickLen === 0) {
        if (findClosingBackticksEnd(clean, i + run, run) !== -1) {
          inTickLen = run;
        }
      } else if (inTickLen === run) {
        inTickLen = 0;
      }
      cur += clean.slice(i, i + run);
      i += run - 1;
      continue;
    }
    if (inTickLen === 0 && ch === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

/** GFM-compliant separator row matcher (accepts 1+ dashes per column, e.g. `| - | :-: | --: |`). */
export function isGfmSeparatorRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes('-')) return false;
  if (!trimmed.includes('|') && !/^:?-{3,}:?$/.test(trimmed)) return false;
  const cells = splitTableCells(trimmed);
  return cells.length >= 1 && cells.every((c) => /^:?-{1,}:?$/.test(c));
}

/** Reject malformed tables so all text remains visible and searchable. */
export function isGfmTableHeader(header: string, separator: string): boolean {
  return header.includes('|') && isGfmSeparatorRow(separator) && splitTableCells(header).length === splitTableCells(separator).length;
}

export function parseColumnAlign(cell: string): 'left' | 'center' | 'right' {
  if (cell.startsWith(':') && cell.endsWith(':')) return 'center';
  if (cell.endsWith(':')) return 'right';
  return 'left';
}

export interface NestedListItemNode {
  indent: number;
  marker: string;
  ordered: boolean;
  startNum: number;
  checked: boolean | null;
  text: string;
  children: NestedListItemNode[];
}

export interface ListGroupNode {
  ordered: boolean;
  startNum: number;
  items: NestedListItemNode[];
}

const LIST_ITEM_RE = /^(\s*)([-*+]|(\d+)[.)])(\s+)(?:\[([ xX])\]\s+)?(.*)$/;

export function buildListTree(lines: string[]): NestedListItemNode[] {
  const roots: NestedListItemNode[] = [];
  const stack: Array<{ item: NestedListItemNode; contentIndent: number }> = [];
  let afterBlank = false;
  for (const raw of lines) {
    if (!raw.trim()) {
      afterBlank = true;
      continue;
    }
    const match = LIST_ITEM_RE.exec(raw);
    const prefix = match?.[1] ?? raw.slice(0, raw.length - raw.trimStart().length);
    const indent = expandMarkdownIndent(prefix).length;
    if (afterBlank) {
      while (stack.length && indent < stack.at(-1)!.contentIndent) stack.pop();
      afterBlank = false;
    }
    if (!match) {
      const current = stack.at(-1)?.item;
      if (current) current.text += `\n${raw.trim()}`;
      continue;
    }
    while (stack.length && indent <= stack.at(-1)!.item.indent) stack.pop();
    const [, , marker, digits, gap, checked, text] = match;
    const parsedStart = Number.parseInt(digits ?? '', 10);
    const item: NestedListItemNode = {
      indent,
      marker: marker!.slice(-1),
      ordered: Boolean(digits),
      startNum: Number.isFinite(parsedStart) ? parsedStart : 1,
      checked: checked === undefined ? null : checked.toLowerCase() === 'x',
      text: text ?? '',
      children: [],
    };
    (stack.at(-1)?.item.children ?? roots).push(item);
    stack.push({ item, contentIndent: expandMarkdownIndent(prefix + marker! + gap!).length });
  }
  return roots;
}

function groupSiblingListItems(nodes: NestedListItemNode[]): ListGroupNode[] {
  const groups: ListGroupNode[] = [];
  for (const node of nodes) {
    const prev = groups[groups.length - 1];
    if (prev && prev.items[0]!.marker === node.marker) {
      prev.items.push(node);
    } else {
      groups.push({ ordered: node.ordered, startNum: node.startNum, items: [node] });
    }
  }
  return groups;
}

export function renderNestedListTree(
  lines: string[],
  renderInline: (text: string, keyPrefix: string) => ReactNode,
  keyPrefix: string,
): ReactNode {
  const roots = buildListTree(lines);
  if (roots.length === 0) return null;

  const renderGroups = (nodes: NestedListItemNode[], levelKey: string, depth: number): ReactNode => {
    const groups = groupSiblingListItems(nodes);
    return groups.map((group, gIdx) => {
      const ListTag = group.ordered ? 'ol' : 'ul';
      const hasTasks = group.items.some((i) => i.checked !== null);
      return (
        <ListTag
          key={`${levelKey}-g-${gIdx}`}
          className={`md-list${hasTasks ? ' md-task-list' : ''}${depth > 0 ? ' md-list-nested' : ''}`}
          start={group.ordered && group.startNum !== 1 ? group.startNum : undefined}
        >
          {group.items.map((item, idx) => (
            <li
              key={`${levelKey}-g-${gIdx}-li-${idx}`}
              className={item.checked !== null ? 'md-task-item' : undefined}
            >
              {item.checked !== null ? (
                <span className={`md-task-box${item.checked ? ' checked' : ''}`} aria-hidden="true">
                  {item.checked ? (
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  ) : null}
                </span>
              ) : null}
              <div className="md-list-item-content">
                <span className={item.checked ? 'md-task-done' : undefined}>
                  {renderInline(item.text, `${levelKey}-g-${gIdx}-t-${idx}`)}
                </span>
                {item.children.length > 0
                  ? renderGroups(item.children, `${levelKey}-g-${gIdx}-c-${idx}`, depth + 1)
                  : null}
              </div>
            </li>
          ))}
        </ListTag>
      );
    });
  };

  return renderGroups(roots, keyPrefix, 0);
}

/* Lightweight Zero-Dependency Syntax Tokenizer for Fenced Code Blocks */
type CodeTokenKind = 'comment' | 'string' | 'keyword' | 'number' | 'type' | 'attr' | 'plain';

const KEYWORD_SET = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'defer', 'del',
  'do', 'elif', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn', 'for', 'from', 'fun',
  'func', 'function', 'go', 'if', 'impl', 'import', 'in', 'interface', 'is', 'lambda', 'let', 'loop',
  'match', 'mod', 'mut', 'new', 'nil', 'None', 'not', 'null', 'object', 'or', 'override', 'package',
  'pass', 'private', 'protected', 'pub', 'public', 'raise', 'readonly', 'return', 'select', 'self',
  'static', 'struct', 'super', 'switch', 'this', 'throw', 'trait', 'true', 'True', 'False', 'try',
  'type', 'typeof', 'undefined', 'use', 'val', 'var', 'void', 'where', 'while', 'with', 'yield',
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'ON', 'GROUP', 'ORDER', 'BY', 'LIMIT',
  'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'ALTER', 'DROP', 'AS', 'AND', 'OR',
]);

const HIGHLIGHT_LANGS = new Set([
  'ts', 'typescript', 'tsx', 'js', 'javascript', 'jsx', 'mjs', 'cjs',
  'py', 'python', 'rs', 'rust', 'kt', 'kotlin', 'kts', 'java', 'go',
  'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'cs', 'csharp', 'swift', 'dart', 'php', 'rb', 'ruby',
  'sh', 'bash', 'zsh', 'shell', 'ps1', 'powershell', 'pwsh',
  'json', 'jsonc', 'yaml', 'yml', 'toml', 'sql', 'sqlite', 'postgres', 'mysql', 'css', 'scss',
]);

const HASH_COMMENT_LANGS = new Set([
  'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'ps1', 'powershell', 'pwsh', 'yaml', 'yml', 'toml', 'rb', 'ruby',
]);

const SQL_LANGS = new Set(['sql', 'sqlite', 'postgres', 'mysql']);
const JSON_LANGS = new Set(['json', 'jsonc']);

function buildCodeTokenRegex(isHashComment: boolean, isSql: boolean): RegExp {
  const parts: string[] = [
    '(\\/\\*[^]*?\\*\\/|\\/\\/[^\\n]*)',
    ...(isHashComment ? ['(#[^\\n]*)'] : []),
    ...(isSql ? ['(--[^\\n]*)'] : []),
    '("(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|`(?:\\\\.|[^`\\\\])*`)',
    '(@[A-Za-z_][\\w.]*)',
    '\\b(0x[0-9a-fA-F_]+|\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?[a-zA-Z%]*)\\b',
    '\\b([A-Za-z_$][\\w$]*)\\b',
  ];
  return new RegExp(parts.join('|'), 'g');
}

const CODE_TOKEN_REGEX_CACHE: readonly RegExp[] = [
  buildCodeTokenRegex(false, false),
  buildCodeTokenRegex(true, false),
  buildCodeTokenRegex(false, true),
  buildCodeTokenRegex(true, true),
];

function isFollowedByColon(code: string, fromIndex: number): boolean {
  let idx = fromIndex;
  const len = code.length;
  while (idx < len) {
    const ch = code.charCodeAt(idx);
    if (ch === 32 || ch === 9 || ch === 13 || ch === 10) {
      idx += 1;
      continue;
    }
    return ch === 58;
  }
  return false;
}

export function highlightCodeTokens(code: string, cleanLang: string): ReactNode | null {
  if (!code || code.length > 24_000 || !HIGHLIGHT_LANGS.has(cleanLang)) return null;

  const isHashComment = HASH_COMMENT_LANGS.has(cleanLang);
  const isSql = SQL_LANGS.has(cleanLang);
  const isJson = JSON_LANGS.has(cleanLang);

  const re = CODE_TOKEN_REGEX_CACHE[(isHashComment ? 1 : 0) | (isSql ? 2 : 0)]!;
  re.lastIndex = 0;

  const out: ReactNode[] = [];
  let last = 0;
  let seq = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(code)) !== null) {
    if (match.index > last) {
      out.push(code.slice(last, match.index));
    }
    const raw = match[0];
    let kind: CodeTokenKind = 'plain';
    if (
      raw.startsWith('//') ||
      raw.startsWith('/*') ||
      (isHashComment && raw.startsWith('#')) ||
      (isSql && raw.startsWith('--'))
    ) {
      kind = 'comment';
    } else if (raw[0] === '"' || raw[0] === "'" || raw[0] === '`') {
      kind = isJson && isFollowedByColon(code, re.lastIndex) ? 'attr' : 'string';
    } else if (raw[0] === '@') {
      kind = 'attr';
    } else if (/^\d/.test(raw)) {
      kind = 'number';
    } else if (KEYWORD_SET.has(raw) || (isSql && KEYWORD_SET.has(raw.toUpperCase()))) {
      kind = 'keyword';
    } else if (/^[A-Z][A-Za-z0-9_]*$/.test(raw) && raw.length >= 2) {
      kind = 'type';
    }

    if (kind === 'plain') {
      out.push(raw);
    } else {
      out.push(
        <span key={seq++} className={`md-tok-${kind}`}>
          {raw}
        </span>,
      );
    }
    last = re.lastIndex;
  }

  if (last < code.length) out.push(code.slice(last));
  return out;
}

export function MarkdownSafeImage({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (failed) {
    return (
      <a href={src} target="_blank" rel="noopener noreferrer" className="md-link md-img-fallback">
        {alt || src}
      </a>
    );
  }

  return (
    <span className="md-img-frame">
      <img
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        className="md-img"
        onError={() => setFailed(true)}
      />
      {alt ? <span className="md-img-caption">{alt}</span> : null}
    </span>
  );
}
