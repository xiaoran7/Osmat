/**
 * Pure shared Markdown block & inline visible-text tokenizer (`markdownInlineParser.ts`).
 * Single source of truth used by both `MarkdownCodeAndBlocks.tsx` (DOM rendering) and
 * `timelineFindIndex.ts` (Find-in-Chat occurrence counting) so indexed match counts always
 * match rendered `<mark class="chat-find-mark">` elements 1:1.
 * Author: Tanner
 */
import {
  buildListTree,
  expandMarkdownIndent,
  isGfmTableHeader,
  isValidFenceInfoString,
  openingMarkdownFence,
  splitMarkdownBlocks,
  splitTableCells,
  type NestedListItemNode,
} from './MarkdownExtras';
import {
  buildInlineMathSpanSource,
  closesMarkdownFence,
  extractDisplayMathBody,
  extractInlineMathBody,
  INLINE_MATH_SPAN_SOURCE,
  INLINE_MATH_TOKEN_SOURCE,
  isCurrencyStealingSubsequentMath,
  type MathSuffixMemo,
} from './MarkdownMath';

const BARE_URL_CJK_STOP =
  '\\u3001\\u3002\\u3008-\\u3011\\u3014-\\u301b\\u301d-\\u301f' +
  '\\uff01\\uff02\\uff07-\\uff09\\uff0c\\uff0e\\uff1a-\\uff1c\\uff1e\\uff1f\\uff3b\\uff3d\\uff5b\\uff5d\\uff5f-\\uff64' +
  '\\u2014\\u2018-\\u201f\\u2026';
// Match balanced labels up to the inline renderer's depth limit. Branches have disjoint first characters.
function labelAtom(depth: number): string {
  const char = String.raw`\\[^\n]|[^\[\]\\\n]`;
  return depth ? `(?:${char}|\\[${labelAtom(depth - 1)}*\\])` : `(?:${char})`;
}

const MD_LABEL_ATOM = labelAtom(3);
const MD_IMAGE_TOKEN_SOURCE = '!\\[(' + MD_LABEL_ATOM + '*)\\]\\(((?:[^()\\s]|\\([^()\\s]*\\))+)\\)';
const MD_LINK_TOKEN_SOURCE = '\\[(' + MD_LABEL_ATOM + '+)\\]\\((<[^<>\\n]+>|(?:[\\\\/]?[a-zA-Z]:[\\\\/](?:[^()\\n]|\\([^()\\n]*\\))+)|(?:\\/(?!\\/|\\\\|\\s)(?:[^()/\\n]|\\([^()/\\n]*\\))+\\/(?:[^()\\n]|\\([^()\\n]*\\))+)|(?:[^()\\s]|\\([^()\\s]*\\))+)\\)';

function inlineSpanAtom(delimiter: string, closingBoundary?: string) {
  const mathSpan = buildInlineMathSpanSource(closingBoundary);
  return (
    '(?:`[^`\\n]+`|`(?![^`\\n]+`)|' +
    mathSpan +
    '|(?!(?:' +
    mathSpan +
    '))\\$|\\\\.|[^`\\\\$\\n' +
    delimiter +
    '])'
  );
}

const INLINE_BOLD_ITALIC_STAR_ATOM = inlineSpanAtom('*', '\\*\\*\\*');
const INLINE_BOLD_ITALIC_UNDERSCORE_ATOM = inlineSpanAtom('_', '___(?![A-Za-z0-9_])');
const INLINE_BOLD_STAR_ATOM = inlineSpanAtom('*', '\\*\\*');
const INLINE_BOLD_UNDERSCORE_ATOM = inlineSpanAtom('_', '__(?![A-Za-z0-9_])');
const INLINE_ITALIC_STAR_PLAIN_ATOM = '(?:`[^`\\n]+`|`(?![^`\\n]+`)|\\\\.|[^`\\\\\\n*])';
const INLINE_ITALIC_STAR_MATH_ATOM = inlineSpanAtom('*');
const INLINE_ITALIC_UNDERSCORE_ATOM = inlineSpanAtom('_', '(?<!\\s)_(?![A-Za-z0-9_{\\\\])');

const INLINE_MATH_SPAN_STICKY_RE = new RegExp(INLINE_MATH_SPAN_SOURCE, 'y');
const INLINE_ITALIC_STAR_MATH_STICKY_RE = new RegExp(
  `(?<!\\*)\\*(?!\\s)${INLINE_ITALIC_STAR_MATH_ATOM}+?(?<!\\s)\\*(?!\\*)`,
  'y',
);

function countUnmatchedMathDollars(text: string, from: number, limit: number): number {
  let unmatched = 0;
  let pos = from;
  while (pos < limit) {
    const ch = text[pos];
    if (ch === '\\') {
      pos += 2;
      continue;
    }
    if (ch === '`') {
      const closeTick = text.indexOf('`', pos + 1);
      if (closeTick !== -1 && closeTick < limit) {
        pos = closeTick + 1;
        continue;
      }
      pos += 1;
      continue;
    }
    if (ch === '$') {
      INLINE_MATH_SPAN_STICKY_RE.lastIndex = pos;
      const m = INLINE_MATH_SPAN_STICKY_RE.exec(text);
      if (m && INLINE_MATH_SPAN_STICKY_RE.lastIndex <= limit && extractInlineMathBody(m[0])) {
        pos = INLINE_MATH_SPAN_STICKY_RE.lastIndex;
        continue;
      }
      unmatched += 1;
    }
    pos += 1;
  }
  return unmatched;
}

/**
 * Resolves single-`*` italic spans containing `$` without overloading a character-class
 * exclusion on `*`. Plain italic (`*$5*`) is matched first so unit-adjacent prices like
 * `*$5*USD; formula ($x$)` and `*$5*kg ($x+1$)` close cleanly; if the plain span has an
 * unclosed `$` that forms a valid math-aware italic span (`*$a*b$*`, `*$f^*(x)$*`) without
 * stealing the opening `$` of a later math span, expands to the math-aware closing `*`.
 */
function resolveItalicStarWithMath(
  text: string,
  start: number,
  plainEnd: number,
  state: { noClosingDollarBefore: number },
): number {
  const nlIdx = text.indexOf('\n', plainEnd);
  const lineEnd = nlIdx === -1 ? text.length : nlIdx;
  if (plainEnd >= lineEnd || plainEnd <= state.noClosingDollarBefore) return plainEnd;
  const nextDollar = text.indexOf('$', plainEnd);
  if (nextDollar === -1 || nextDollar >= lineEnd) return plainEnd;

  let pos = start + 1;
  const innerEnd = plainEnd - 1;
  while (pos < innerEnd) {
    const ch = text[pos];
    if (ch === '\\') {
      pos += 2;
      continue;
    }
    if (ch === '`') {
      const closeTick = text.indexOf('`', pos + 1);
      if (closeTick !== -1 && closeTick < innerEnd) {
        pos = closeTick + 1;
        continue;
      }
      pos += 1;
      continue;
    }
    if (ch === '$') {
      INLINE_MATH_SPAN_STICKY_RE.lastIndex = pos;
      const mathMatch = INLINE_MATH_SPAN_STICKY_RE.exec(text);
      if (mathMatch && extractInlineMathBody(mathMatch[0])) {
        const mathEnd = INLINE_MATH_SPAN_STICKY_RE.lastIndex;
        if (mathEnd <= innerEnd) {
          pos = mathEnd;
          continue;
        }
        INLINE_ITALIC_STAR_MATH_STICKY_RE.lastIndex = start;
        const fullMatch = INLINE_ITALIC_STAR_MATH_STICKY_RE.exec(text);
        if (!fullMatch) return plainEnd;
        const mathItalicEnd = INLINE_ITALIC_STAR_MATH_STICKY_RE.lastIndex;
        if (mathEnd === mathItalicEnd - 1) return mathItalicEnd;

        const crossDollarIdx = mathMatch[0].startsWith('$$') ? mathEnd - 2 : mathEnd - 1;
        INLINE_MATH_SPAN_STICKY_RE.lastIndex = crossDollarIdx;
        const stolenMatch = INLINE_MATH_SPAN_STICKY_RE.exec(text);
        if (!stolenMatch || !extractInlineMathBody(stolenMatch[0])) {
          return mathItalicEnd;
        }
        const limit = Math.min(lineEnd, Math.max(mathItalicEnd, INLINE_MATH_SPAN_STICKY_RE.lastIndex));
        const unmatchedFromCross = countUnmatchedMathDollars(text, crossDollarIdx, limit);
        const unmatchedAfterCross = countUnmatchedMathDollars(text, crossDollarIdx + 1, limit);
        return unmatchedFromCross < unmatchedAfterCross ? plainEnd : mathItalicEnd;
      }
      if (!/\$(?!\d)/.test(text.slice(plainEnd, lineEnd))) {
        state.noClosingDollarBefore = lineEnd;
        return plainEnd;
      }
    }
    pos += 1;
  }
  return plainEnd;
}

const INLINE_TOKEN_SOURCE = [
  '(`{2,})([^\\n]+?)\\1',
  '`[^`\\n]+`',
  '\\\\([\\\\`*_\\[\\]{}()#+\\-.!~|$<>])',
  INLINE_MATH_TOKEN_SOURCE,
  '<br\\s*\\/?>',
  '<kbd>([^<\\n]+?)<\\/kbd>',
  '<sup>([^<\\n]+?)<\\/sup>',
  '<sub>([^<\\n]+?)<\\/sub>',
  MD_IMAGE_TOKEN_SOURCE,
  `\\*\\*\\*${INLINE_BOLD_ITALIC_STAR_ATOM}+?\\*\\*\\*`,
  `(?<![A-Za-z0-9_])___${INLINE_BOLD_ITALIC_UNDERSCORE_ATOM}+?___(?![A-Za-z0-9_])`,
  `\\*\\*${INLINE_BOLD_STAR_ATOM}+?\\*\\*`,
  `(?<![A-Za-z0-9_])__${INLINE_BOLD_UNDERSCORE_ATOM}+?__(?![A-Za-z0-9_])`,
  `~~${inlineSpanAtom('~', '~~')}+?~~`,
  `==${inlineSpanAtom('=', '==')}+?==`,
  MD_LINK_TOKEN_SOURCE,
  '<((?:https?:\\/\\/|mailto:)[^\\s<>]+)>',
  `(?<!\\*)\\*(?!\\s)(?:${INLINE_ITALIC_STAR_PLAIN_ATOM}+?(?<!\\s)\\*(?!\\*)|${INLINE_ITALIC_STAR_MATH_ATOM}+?(?<!\\s)\\*(?!\\*))`,
  `(?<![A-Za-z0-9_])_(?!\\s)${INLINE_ITALIC_UNDERSCORE_ATOM}+?(?<!\\s)_(?![A-Za-z0-9_])`,
  `\\bhttps?:\\/\\/[^\\s<>()${BARE_URL_CJK_STOP}]+(?:\\([^\\s<>()${BARE_URL_CJK_STOP}]*\\)|[^\\s<>().,!?;:'"\\]}${BARE_URL_CJK_STOP}])`,
].join('|');

const INLINE_TOKEN_POOL: readonly RegExp[] = [
  new RegExp(INLINE_TOKEN_SOURCE, 'g'),
  new RegExp(INLINE_TOKEN_SOURCE, 'g'),
  new RegExp(INLINE_TOKEN_SOURCE, 'g'),
  new RegExp(INLINE_TOKEN_SOURCE, 'g'),
];

export type InlineMarkdownTokenKind =
  | 'plain'
  | 'code'
  | 'escape'
  | 'math'
  | 'mathText'
  | 'br'
  | 'kbd'
  | 'sup'
  | 'sub'
  | 'image'
  | 'boldItalic'
  | 'bold'
  | 'strike'
  | 'mark'
  | 'link'
  | 'autolink'
  | 'italic'
  | 'url'
  | 'raw';

export function scanInlineMarkdown(
  text: string,
  depth: number,
  emit: (kind: InlineMarkdownTokenKind, value: string, extra?: string) => void,
): void {
  if (!text) return;
  if (depth > 3) {
    emit('plain', text);
    return;
  }

  let lastIndex = 0;
  const italicMathState = { noClosingDollarBefore: -1 };
  let mathSuffixMemo: MathSuffixMemo | undefined;
  const regex = INLINE_TOKEN_POOL[depth]!;
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    const raw = match[0];
    if (
      raw.startsWith('$') &&
      !raw.startsWith('$$') &&
      raw.endsWith('$') &&
      raw.length >= 3 &&
      isCurrencyStealingSubsequentMath(
        text,
        regex.lastIndex,
        raw,
        (mathSuffixMemo ??= new Map()),
      )
    ) {
      regex.lastIndex = match.index + 1;
      continue;
    }
    if (match.index > lastIndex) {
      emit('plain', text.slice(lastIndex, match.index));
    }
    if (match[1] && match[2] !== undefined) {
      let inner = match[2];
      if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && /[^\s]/.test(inner)) {
        inner = inner.slice(1, -1);
      }
      emit('code', inner);
    } else if (raw.startsWith('`') && raw.endsWith('`') && raw.length >= 2) {
      emit('code', raw.slice(1, -1));
    } else if (match[3] !== undefined) {
      emit('escape', match[3]);
    } else if (raw.startsWith('$') && raw.endsWith('$') && raw.length >= 2) {
      const tex = extractInlineMathBody(raw);
      if (tex) {
        emit('math', tex);
      } else {
        emit('mathText', raw);
      }
    } else if (/^<br\s*\/?>$/i.test(raw)) {
      emit('br', '');
    } else if (match[4] !== undefined) {
      emit('kbd', match[4]);
    } else if (match[5] !== undefined) {
      emit('sup', match[5]);
    } else if (match[6] !== undefined) {
      emit('sub', match[6]);
    } else if (raw.startsWith('![') && match[8]) {
      emit('image', match[7] ?? '', match[8]);
    } else if (
      (raw.startsWith('***') && raw.endsWith('***') && raw.length >= 6) ||
      (raw.startsWith('___') && raw.endsWith('___') && raw.length >= 6)
    ) {
      emit('boldItalic', raw.slice(3, -3));
    } else if (
      (raw.startsWith('**') && raw.endsWith('**') && raw.length >= 4) ||
      (raw.startsWith('__') && raw.endsWith('__') && raw.length >= 4)
    ) {
      emit('bold', raw.slice(2, -2));
    } else if (raw.startsWith('~~') && raw.endsWith('~~') && raw.length >= 4) {
      emit('strike', raw.slice(2, -2));
    } else if (raw.startsWith('==') && raw.endsWith('==') && raw.length >= 4) {
      emit('mark', raw.slice(2, -2));
    } else if (raw.startsWith('[') && match[9] && match[10]) {
      const label = match[9];
      const href = match[10].startsWith('<') && match[10].endsWith('>')
        ? match[10].slice(1, -1).trim()
        : match[10];
      emit('link', label, href);
    } else if (match[11]) {
      const href = match[11];
      const label = href.replace(/^mailto:/i, '');
      emit('autolink', label, href);
    } else if (
      (raw.startsWith('*') && raw.endsWith('*') && raw.length >= 3) ||
      (raw.startsWith('_') && raw.endsWith('_') && raw.length >= 3)
    ) {
      if (raw.startsWith('*') && raw.includes('$')) {
        const expandedEnd = resolveItalicStarWithMath(text, match.index, regex.lastIndex, italicMathState);
        if (expandedEnd > regex.lastIndex) {
          regex.lastIndex = expandedEnd;
          emit('italic', text.slice(match.index + 1, expandedEnd - 1));
          lastIndex = regex.lastIndex;
          continue;
        }
      }
      emit('italic', raw.slice(1, -1));
    } else if (/^https?:\/\//i.test(raw)) {
      emit('url', raw);
    } else {
      emit('raw', raw);
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    emit('plain', text.slice(lastIndex));
  }
}

export function visitInlineHighlightSegments(
  text: string,
  onSegment: (segment: string) => void,
  depth = 0,
): void {
  scanInlineMarkdown(text, depth, (kind, value) => {
    switch (kind) {
      case 'plain':
      case 'code':
      case 'escape':
      case 'mathText':
      case 'kbd':
      case 'autolink':
      case 'url':
      case 'raw':
        onSegment(value);
        break;
      case 'sup':
      case 'sub':
      case 'boldItalic':
      case 'bold':
      case 'strike':
      case 'mark':
      case 'link':
      case 'italic':
        visitInlineHighlightSegments(value, onSegment, depth + 1);
        break;
      case 'math':
      case 'br':
      case 'image':
        break;
    }
  });
}

export function parseFencedCodeBlock(
  trimmedBlock: string,
): { lang: string; code: string; isValidClosingFence: boolean } | null {
  const fenceStart = /^(`{3,}|~{3,})([^\n]*)\n?([\s\S]*)$/.exec(trimmedBlock);
  if (!fenceStart) return null;
  const marker = fenceStart[1]!;
  if (!isValidFenceInfoString(marker[0]!, fenceStart[2] ?? '')) return null;
  const lang = fenceStart[2]?.trim() ?? '';
  let body = fenceStart[3] ?? '';
  const lastNl = body.lastIndexOf('\n');
  const isValidClosingFence = closesMarkdownFence(body.slice(lastNl + 1), marker);
  if (isValidClosingFence) {
    body = lastNl === -1 ? '' : body.slice(0, lastNl);
  }
  return { lang, code: body, isValidClosingFence };
}

export function stripMarkdownQuote(lines: readonly string[]): string[] {
  let fence: string | null = null;
  return lines.map(line => {
    const body = line.trimStart().replace(/^>[ \t]?/, '');
    const trimmed = body.replace(/^(?:[ \t]*>)*[ \t]*/, '');
    if (fence) {
      if (closesMarkdownFence(trimmed, fence)) fence = null;
      return body;
    }
    fence = openingMarkdownFence(trimmed);
    if (fence || !line.includes('\t')) return body;
    return line.replace(/^(?:[ \t]*>)+[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?/, expandMarkdownIndent)
      .trimStart().replace(/^> ?/, '');
  });
}

export function parseMarkdownAlert(stripped: readonly string[]) {
  const marker = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i.exec(stripped[0] ?? '');
  if (!marker) return null;
  const lines = stripped.slice(1);
  if (marker[2]) lines.unshift(marker[2]);
  return { kind: marker[1]!.toUpperCase(), body: lines.join('\n') };
}

function visitListNodes(nodes: readonly NestedListItemNode[], onSegment: (segment: string) => void): void {
  for (const item of nodes) {
    visitInlineHighlightSegments(item.text, onSegment);
    if (item.children.length > 0) {
      visitListNodes(item.children, onSegment);
    }
  }
}

function visitMarkdownBlockHighlightSegments(
  block: string,
  onSegment: (segment: string) => void,
  nestDepth = 0,
): void {
  const trimmed = block.trimStart();

  const detailsMatch = /^<details(?:\s+open)?(?:\s[^>]*)?>\s*([\s\S]*?)(?:<\/details>\s*)?$/i.exec(trimmed);
  if (detailsMatch && nestDepth < 2) {
    const innerRaw = (detailsMatch[1] ?? '').trim();
    const summaryHit = /^<summary>([\s\S]*?)<\/summary>\s*([\s\S]*)$/i.exec(innerRaw);
    if (summaryHit) {
      visitInlineHighlightSegments(summaryHit[1]!.trim(), onSegment);
    }
    const bodyMd = summaryHit ? summaryHit[2]!.trim() : innerRaw;
    if (bodyMd) {
      for (const innerBlock of splitMarkdownBlocks(bodyMd)) {
        visitMarkdownBlockHighlightSegments(innerBlock, onSegment, nestDepth + 1);
      }
    }
    return;
  }

  const fenced = parseFencedCodeBlock(trimmed);
  if (fenced) {
    const cleanLang = fenced.lang.trim().toLowerCase().split(/\s+/)[0] ?? '';
    if (cleanLang === 'diff' || cleanLang === 'patch') {
      for (const line of fenced.code.split('\n')) {
        onSegment(line);
      }
    } else {
      onSegment(fenced.code);
    }
    return;
  }

  if (extractDisplayMathBody(trimmed)) return;
  if (/^(?:---|\*\*\*|___)\s*$/.test(trimmed)) return;

  const hMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
  if (hMatch) {
    visitInlineHighlightSegments(hMatch[2]!, onSegment);
    return;
  }

  const lines = block.split('\n');

  if (lines.length >= 2 && isGfmTableHeader(lines[0]!, lines[1]!)) {
    const headers = splitTableCells(lines[0]!);
    for (const h of headers) {
      visitInlineHighlightSegments(h, onSegment);
    }
    const rows = lines.slice(2).filter((l) => l.trim().includes('|')).map(splitTableCells);
    for (const r of rows) {
      for (let ci = 0; ci < headers.length; ci += 1) {
        visitInlineHighlightSegments(r[ci] ?? '', onSegment);
      }
    }
    return;
  }

  if (lines.every((l) => l.trimStart().startsWith('>') || !l.trim())) {
    const stripped = stripMarkdownQuote(lines);
    const alert = parseMarkdownAlert(stripped);
    if (alert) {
      const rest = alert.body;
      if (rest && nestDepth < 2) {
        for (const innerBlock of splitMarkdownBlocks(rest)) {
          visitMarkdownBlockHighlightSegments(innerBlock, onSegment, nestDepth + 1);
        }
      } else if (rest) {
        visitInlineHighlightSegments(rest, onSegment);
      }
      return;
    }
    const innerQuoteText = stripped.join('\n').trim();
    if (innerQuoteText && nestDepth < 2) {
      for (const innerBlock of splitMarkdownBlocks(innerQuoteText)) {
        visitMarkdownBlockHighlightSegments(innerBlock, onSegment, nestDepth + 1);
      }
    } else if (innerQuoteText) {
      visitInlineHighlightSegments(innerQuoteText, onSegment);
    }
    return;
  }

  if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[0] ?? '')) {
    visitListNodes(buildListTree(lines), onSegment);
    return;
  }

  visitInlineHighlightSegments(block, onSegment);
}

export function visitMarkdownHighlightSegments(
  content: string,
  onSegment: (segment: string) => void,
): void {
  if (!content) return;
  for (const block of splitMarkdownBlocks(content)) {
    visitMarkdownBlockHighlightSegments(block, onSegment, 0);
  }
}
