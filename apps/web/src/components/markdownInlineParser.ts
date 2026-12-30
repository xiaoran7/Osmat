/**
 * Pure shared Markdown block & inline visible-text tokenizer (`markdownInlineParser.ts`).
 * Single source of truth used by both `MarkdownCodeAndBlocks.tsx` (DOM rendering) and
 * `timelineFindIndex.ts` (Find-in-Chat occurrence counting) so indexed match counts always
 * match rendered `<mark class="chat-find-mark">` elements 1:1.
 * Author: Tanner
 */
import {
  buildListTree,
  isGfmTableHeader,
  splitMarkdownBlocks,
  splitTableCells,
  type NestedListItemNode,
} from './MarkdownExtras';
import { extractDisplayMathBody, extractInlineMathBody, INLINE_MATH_TOKEN_SOURCE } from './MarkdownMath';

const BARE_URL_CJK_STOP =
  '\\u3001\\u3002\\u3008-\\u3011\\u3014-\\u301b\\u301d-\\u301f' +
  '\\uff01\\uff02\\uff07-\\uff09\\uff0c\\uff0e\\uff1a-\\uff1c\\uff1e\\uff1f\\uff3b\\uff3d\\uff5b\\uff5d\\uff5f-\\uff64' +
  '\\u2014\\u2018-\\u201f\\u2026';
const MD_IMAGE_TOKEN_SOURCE = '!\\[([^\\]\\n]*)\\]\\(((?:[^()\\s]|\\([^()\\s]*\\))+)\\)';
const MD_LINK_TOKEN_SOURCE = '\\[([^\\]\\n]+)\\]\\((<[^<>\\n]+>|(?:[\\\\/]?[a-zA-Z]:[\\\\/](?:[^()\\n]|\\([^()\\n]*\\))+)|(?:\\/(?!\\/|\\\\|\\s)(?:[^()/\\n]|\\([^()/\\n]*\\))+\\/(?:[^()\\n]|\\([^()\\n]*\\))+)|(?:[^()\\s]|\\([^()\\s]*\\))+)\\)';

function inlineSpanAtom(delimiter: string) {
  return '(?:`[^`\\n]+`|`(?![^`\\n]+`)|\\\\.|[^`\\\\\\n' + delimiter + '])';
}

const INLINE_SPAN_ATOM = inlineSpanAtom('*');
const INLINE_UNDERSCORE_ATOM = inlineSpanAtom('_');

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
  `\\*\\*\\*${INLINE_SPAN_ATOM}+?\\*\\*\\*`,
  `(?<![A-Za-z0-9_])___${INLINE_UNDERSCORE_ATOM}+?___(?![A-Za-z0-9_])`,
  `\\*\\*${INLINE_SPAN_ATOM}+?\\*\\*`,
  `(?<![A-Za-z0-9_])__${INLINE_UNDERSCORE_ATOM}+?__(?![A-Za-z0-9_])`,
  `~~${inlineSpanAtom('~')}+?~~`,
  `==${inlineSpanAtom('=')}+?==`,
  MD_LINK_TOKEN_SOURCE,
  '<((?:https?:\\/\\/|mailto:)[^\\s<>]+)>',
  `(?<!\\*)\\*(?!\\s)${INLINE_SPAN_ATOM}+?(?<!\\s)\\*(?!\\*)`,
  `(?<![A-Za-z0-9_])_(?!\\s)${INLINE_UNDERSCORE_ATOM}+?(?<!\\s)_(?![A-Za-z0-9_])`,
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
  const regex = INLINE_TOKEN_POOL[depth]!;
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      emit('plain', text.slice(lastIndex, match.index));
    }
    const raw = match[0];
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
  const lang = fenceStart[2]?.trim() ?? '';
  let body = fenceStart[3] ?? '';
  const lastNl = body.lastIndexOf('\n');
  const lastLine = (lastNl === -1 ? body : body.slice(lastNl + 1)).trim();
  const fenceChar = marker[0] ?? '`';
  let isValidClosingFence = lastLine.length >= marker.length;
  if (isValidClosingFence) {
    for (let i = 0; i < lastLine.length; i += 1) {
      if (lastLine[i] !== fenceChar) {
        isValidClosingFence = false;
        break;
      }
    }
  }
  if (isValidClosingFence) {
    body = lastNl === -1 ? '' : body.slice(0, lastNl);
  }
  return { lang, code: body, isValidClosingFence };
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
    const stripped = lines.map((l) => l.trimStart().replace(/^>\s?/, ''));
    const alertHit = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i.exec(stripped[0] ?? '');
    if (alertHit) {
      const rest = [alertHit[2], ...stripped.slice(1)].filter((s) => s !== undefined && s !== '').join('\n');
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
