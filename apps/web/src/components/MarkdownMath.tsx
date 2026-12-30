/**
 * Osmat — Lazy-Loaded KaTeX LaTeX Math Renderer (`MarkdownMath.tsx`).
 * Consumes `@xiaoran7/agenthub-remote-core/chat-ux` (`normalizeLatexDelimiters`) so
 * `\[...\]`, `\(...\)`, `$$...$$`, and `$...$` render identically across local Osmat
 * chats and remote AgentHub transcripts with zero initial-bundle overhead.
 * Author: Tanner
 */
import { memo, useEffect, useState } from 'react';
import { normalizeLatexDelimiters as vendorNormalizeLatexDelimiters } from '@xiaoran7/agenthub-remote-core/chat-ux';

export function isValidFenceInfoString(fenceChar: string, infoString: string): boolean {
  return fenceChar !== '`' || !infoString.includes('`');
}

export function closesMarkdownFence(line: string, marker: string): boolean {
  return /^[ \t]*(`{3,}|~{3,})[ \t]*\r?$/.exec(line)?.[1]?.startsWith(marker) ?? false;
}

export function findClosingFenceEnd(source: string, start: number, marker: string): number {
  let cursor = start;
  while (cursor < source.length) {
    const next = source.indexOf('\n', cursor);
    const end = next === -1 ? source.length : next;
    if (closesMarkdownFence(source.slice(cursor, end), marker)) return next === -1 ? end : end + 1;
    cursor = end + 1;
  }
  return -1;
}

/**
 * Normalizes `\[...\]` and `\(...\)` LaTeX delimiters to `$$...$$` and `$...$` outside
 * valid CommonMark fenced code blocks and inline code spans.
 */
export function normalizeLatexDelimiters(markdown: string): string {
  if (!markdown.includes('\\(') && !markdown.includes('\\[')) {
    return markdown;
  }
  if (!/(?:^|\n)[ \t]*(?:`{3,}|~{3,})/.test(markdown)) {
    return vendorNormalizeLatexDelimiters(markdown);
  }
  const len = markdown.length;
  let out = '';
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
            if (nl === -1) {
              out += markdown.slice(i);
              break;
            }
            const endPos = findClosingFenceEnd(markdown, nl + 1, ch.repeat(fenceLen));
            if (endPos === -1) return out + markdown.slice(i);
            out += markdown.slice(i, endPos);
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
        out += markdown.slice(i, close + ticks);
        i = close + ticks;
        atLineStart = false;
        continue;
      }
    }

    if (ch === '\\' && i + 1 < len) {
      const next = markdown[i + 1]!;
      if (next === '(') {
        const close = markdown.indexOf('\\)', i + 2);
        if (close !== -1 && !markdown.slice(i + 2, close).includes('\n\n')) {
          const inner = markdown.slice(i + 2, close).trim();
          if (inner.length > 0) {
            out += `$${inner}$`;
            i = close + 2;
            atLineStart = false;
            continue;
          }
        }
      } else if (next === '[') {
        const close = markdown.indexOf('\\]', i + 2);
        if (close !== -1) {
          const inner = markdown.slice(i + 2, close).trim();
          if (inner.length > 0) {
            out += `\n$$\n${inner}\n$$\n`;
            i = close + 2;
            atLineStart = false;
            continue;
          }
        }
      }
    }

    out += ch;
    atLineStart = ch === '\n';
    i += 1;
  }
  return out;
}

interface KatexModule {
  renderToString: (
    tex: string,
    options?: {
      displayMode?: boolean;
      throwOnError?: boolean;
      strict?: boolean | string;
      trust?: boolean;
      maxSize?: number;
      maxExpand?: number;
    },
  ) => string;
}

let cachedKatex: KatexModule | null = null;
let katexLoadPromise: Promise<KatexModule | null> | null = null;

function ensureKatexLoaded(): Promise<KatexModule | null> {
  if (cachedKatex) return Promise.resolve(cachedKatex);
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([
      import('katex'),
      import('katex/dist/katex.min.css'),
    ])
      .then(([mod]) => {
        const api = (mod.default ?? mod) as unknown as KatexModule;
        cachedKatex = api;
        return api;
      })
      .catch(() => {
        katexLoadPromise = null;
        return null;
      });
  }
  return katexLoadPromise;
}

const EVEN_BACKSLASH_LOOKBEHIND = '(?<=(?:^|[^\\\\])(?:\\\\\\\\)*)';
const UNESCAPED_DOUBLE_DOLLAR_RE = /(?<=(?:^|[^\\])(?:\\\\)*)\$\$/;
const ODD_TRAILING_BACKSLASH_RE = /(?<!\\)(?:\\\\)*\\$/;

/**
 * Extracts a standalone display-math block (`$$...$$`) if the entire block is wrapped in `$$`
 * and does not contain internal unescaped `$$` delimiters.
 */
export function extractDisplayMathBody(block: string): string | null {
  const trimmed = block.trim();
  if (!trimmed.startsWith('$$') || !trimmed.endsWith('$$') || trimmed.length < 5) {
    return null;
  }
  const rawInner = trimmed.slice(2, -2);
  if (UNESCAPED_DOUBLE_DOLLAR_RE.test(rawInner) || ODD_TRAILING_BACKSLASH_RE.test(rawInner)) {
    return null;
  }
  const inner = rawInner.trim();
  return inner.length > 0 ? inner : null;
}

/**
 * Extracts the LaTeX body from a matched inline math token (`$$...$$` or `$...$`),
 * returning `null` for pure dollar runs, empty spans, or pure numbers
 * (e.g. `$$$$$`, `$10,000$`, `$$100$$`).
 */
export function extractInlineMathBody(raw: string): string | null {
  if (/^\$+$/.test(raw)) return null;
  let body: string;
  if (raw.startsWith('$$') && raw.endsWith('$$')) {
    if (raw.length < 5) return null;
    body = raw.slice(2, -2).trim();
  } else if (raw.startsWith('$') && raw.endsWith('$')) {
    if (raw.length < 3) return null;
    body = raw.slice(1, -1).trim();
  } else {
    return null;
  }
  if (!body || /^\d[\d,.\s]*$/.test(body)) return null;
  return body;
}

const LATIN_LETTER = 'a-zA-Z\\u00c0-\\u00d6\\u00d8-\\u00f6\\u00f8-\\u024f\\u1e00-\\u1eff';
const LATIN_CHAR = `[${LATIN_LETTER}][\\u0300-\\u036f]*`;
const INLINE_MATH_PROSE_WORD =
  `(?:(?:${LATIN_CHAR}){2}|${LATIN_CHAR}(?:[-\\u2010-\\u2014](?:${LATIN_CHAR}){2}|&${LATIN_CHAR}|['’](?:${LATIN_CHAR}){2}|\\.${LATIN_CHAR}\\.|\\+\\+|#|[+-]\\s+(?:${LATIN_CHAR}){2}))`;

const INLINE_MATH_CURRENCY_GUARD =
  `(?!\\d[\\d,.]*(?:(?:\\s*[-\\u2010-\\u2014~～/]\\s*\\$)|(?:[-\\u2010-\\u2014~～]\\d[\\d,.]*)?(?:\\/[\\u3400-\\u9fff]|(?:[kKmMbB]|USD|usd|\\/[a-zA-Z]{2,})?[,.;:!?)}\\]]?(?:\\s*[\\u3000-\\u303f\\u3400-\\u9fff\\uff00-\\uffef\\u2013\\u2014\\u2018\\u2019\\u201c\\u201d\\u2026]|\\s+(?:${INLINE_MATH_PROSE_WORD}|[aAiI](?:,\\s+|\\s+)${INLINE_MATH_PROSE_WORD}|[iI]['’][mMdD]\\b)|\\s*$))))`;

/**
 * Builds a capturing-group-free inline math span matcher (`$$...$$` or `$...$`) reused by both
 * `INLINE_MATH_RE` and `markdownInlineParser.ts` (`inlineSpanAtom`). When `forbiddenBoundary`
 * is provided, prevents a candidate math span from crossing the enclosing emphasis delimiter.
 */
export function buildInlineMathSpanSource(forbiddenBoundary?: string): string {
  const bodyAtom = forbiddenBoundary
    ? `(?:(?!${forbiddenBoundary})(?:\\\\.|[^$\\\\\\n]))`
    : '(?:\\\\.|[^$\\\\\\n])';
  return (
    `(?:${EVEN_BACKSLASH_LOOKBEHIND}\\$\\$(?!\\$)${bodyAtom}+?${EVEN_BACKSLASH_LOOKBEHIND}\\$\\$|` +
    `${EVEN_BACKSLASH_LOOKBEHIND}\\$(?!\\$)(?!\\s)${INLINE_MATH_CURRENCY_GUARD}${bodyAtom}+?(?<!\\s)${EVEN_BACKSLASH_LOOKBEHIND}\\$(?!\\d))`
  );
}

export const INLINE_MATH_SPAN_SOURCE = buildInlineMathSpanSource();
const INLINE_MATH_SPAN_STICKY_RE = new RegExp(INLINE_MATH_SPAN_SOURCE, 'y');
const DIGIT_SPACE_MATH_PREFIX_RE =
  /^\$\d[\d,.]*(?:[-\u2010-\u2014~～]\d[\d,.]*)?(?:[kKmMbB]|USD|usd)?[,.;:!?)}\]]?\s+/;

function advanceMathCursor(
  text: string,
  from: number,
  lineEnd: number,
): { pos: number; unmatched: number } {
  let pos = from;
  while (pos < lineEnd) {
    const ch = text[pos];
    if (ch === '\\') {
      pos += 2;
      continue;
    }
    if (ch === '`') {
      const closeTick = text.indexOf('`', pos + 1);
      if (closeTick !== -1 && closeTick < lineEnd) {
        pos = closeTick + 1;
        continue;
      }
      pos += 1;
      continue;
    }
    if (ch === '$') {
      INLINE_MATH_SPAN_STICKY_RE.lastIndex = pos;
      const m = INLINE_MATH_SPAN_STICKY_RE.exec(text);
      if (m && INLINE_MATH_SPAN_STICKY_RE.lastIndex <= lineEnd && extractInlineMathBody(m[0])) {
        return { pos: INLINE_MATH_SPAN_STICKY_RE.lastIndex, unmatched: 0 };
      }
      return { pos: pos + 1, unmatched: 1 };
    }
    pos += 1;
  }
  return { pos: lineEnd, unmatched: 0 };
}

export type MathSuffixMemo = Map<number, number>;

function countSuffixUnmatched(
  text: string,
  start: number,
  lineEnd: number,
  memo: MathSuffixMemo,
): number {
  const cached = memo.get(start);
  if (cached !== undefined) return cached;

  const trail: Array<{ pos: number; delta: number }> = [];
  let pos = start;
  let total = 0;

  while (pos < lineEnd) {
    const hit = memo.get(pos);
    if (hit !== undefined) {
      total = hit;
      break;
    }
    const next = advanceMathCursor(text, pos, lineEnd);
    trail.push({ pos, delta: next.unmatched });
    pos = next.pos;
  }

  for (let i = trail.length - 1; i >= 0; i -= 1) {
    total += trail[i]!.delta;
    memo.set(trail[i]!.pos, total);
  }
  return total;
}

/**
 * Returns true when a digit-space single-dollar match (`$5 ... $`) would steal the opening `$`
 * of a subsequent paired inline math span (e.g. `A $5 B2B plan; formula ($x$).`), while
 * preserving real digit-starting formulas (e.g. `$2 x + 1$`, `$2 x-1$`, `$2 x + 1$,$3 a = 6$`).
 * Uses iterative memoized suffix pairing so arbitrarily long lines stay exact in O(N) time.
 */
export function isCurrencyStealingSubsequentMath(
  text: string,
  matchEnd: number,
  raw: string,
  memo?: MathSuffixMemo,
): boolean {
  if (raw.startsWith('$$') || !DIGIT_SPACE_MATH_PREFIX_RE.test(raw)) {
    return false;
  }
  const closeDollarIdx = matchEnd - 1;
  const nlIdx = text.indexOf('\n', closeDollarIdx);
  const lineEnd = nlIdx === -1 ? text.length : nlIdx;

  INLINE_MATH_SPAN_STICKY_RE.lastIndex = closeDollarIdx;
  const stolenMatch = INLINE_MATH_SPAN_STICKY_RE.exec(text);
  if (
    !stolenMatch ||
    INLINE_MATH_SPAN_STICKY_RE.lastIndex > lineEnd ||
    !extractInlineMathBody(stolenMatch[0])
  ) {
    return false;
  }

  const stolenEnd = INLINE_MATH_SPAN_STICKY_RE.lastIndex;
  const cache = memo ?? new Map<number, number>();
  const u1 = countSuffixUnmatched(text, stolenEnd, lineEnd, cache);
  const u2 = countSuffixUnmatched(text, closeDollarIdx + 1, lineEnd, cache);
  return u1 < u2;
}

/**
 * Inline `$$...$$` / `$...$` matcher rejecting currency literals like `$10`, `$50.00`,
 * CJK prices (`$10元`, `$10，`, `$10-$20`, `$10/月`), or escaped `\$` even when followed
 * later on the same line by real math `$f^*(x)$` or `$$E=mc^2$$`.
 * Consumes unmatched `$$+` runs in a trailing branch (rejected by `extractInlineMathBody`)
 * so unclosed `$$` cannot open a false `$...$` match while adjacent formulas (`$x$$y$`,
 * `$$x$$$$y$$`, `$$x$$$y$`) remain supported.
 * IMPORTANT: Must contain NO capturing groups so `INLINE_TOKEN_SOURCE` positional groups
 * in `markdownInlineParser.ts` do not shift.
 */
const INLINE_MATH_RE = new RegExp(
  `(?:${INLINE_MATH_SPAN_SOURCE}|${EVEN_BACKSLASH_LOOKBEHIND}` + '\\${2,})',
  'g',
);
export const INLINE_MATH_TOKEN_SOURCE = INLINE_MATH_RE.source;

export function splitInlineMathSegments(
  text: string,
): Array<{ type: 'text' | 'math'; value: string }> | null {
  if (!text.includes('$')) return null;
  const segments: Array<{ type: 'text' | 'math'; value: string }> = [];
  let mathSuffixMemo: MathSuffixMemo | undefined;
  INLINE_MATH_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_MATH_RE.exec(text)) !== null) {
    if (
      match[0].startsWith('$') &&
      !match[0].startsWith('$$') &&
      isCurrencyStealingSubsequentMath(
        text,
        INLINE_MATH_RE.lastIndex,
        match[0],
        (mathSuffixMemo ??= new Map()),
      )
    ) {
      INLINE_MATH_RE.lastIndex = match.index + 1;
      continue;
    }
    const body = extractInlineMathBody(match[0]);
    // Reject obvious currency / empty spans like "$10 and $20" or "$$100$$"
    if (!body) continue;
    if (match.index > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, match.index) });
    }
    segments.push({ type: 'math', value: body });
    lastIndex = INLINE_MATH_RE.lastIndex;
  }
  if (segments.length === 0) return null;
  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) });
  }
  return segments;
}

export const MathFormula = memo(function MathFormula({
  tex,
  display = false,
}: {
  tex: string;
  display?: boolean;
}) {
  const [katexApi, setKatexApi] = useState<KatexModule | null>(() => cachedKatex);

  useEffect(() => {
    if (katexApi) return;
    let alive = true;
    void ensureKatexLoaded().then((api) => {
      if (alive && api) setKatexApi(api);
    });
    return () => {
      alive = false;
    };
  }, [katexApi]);

  if (!katexApi) {
    return display ? (
      <div className="md-math-block md-math-fallback">
        <code>{tex}</code>
      </div>
    ) : (
      <code className="md-math-inline md-math-fallback">{tex}</code>
    );
  }

  let html = '';
  try {
    html = katexApi.renderToString(tex, {
      displayMode: display,
      throwOnError: false,
      strict: false,
      trust: false,
      maxSize: 20,
      maxExpand: 200,
    });
  } catch {
    html = '';
  }

  if (!html) {
    return display ? (
      <div className="md-math-block md-math-fallback">
        <code>{tex}</code>
      </div>
    ) : (
      <code className="md-math-inline md-math-fallback">{tex}</code>
    );
  }

  return display ? (
    <div
      className="md-math-block"
      // KaTeX escapes raw HTML when `trust` is omitted (defaults to false).
      dangerouslySetInnerHTML={{ __html: html }}
    />
  ) : (
    <span
      className="md-math-inline"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});
