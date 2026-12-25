/**
 * Osmat — Lazy-Loaded KaTeX LaTeX Math Renderer (`MarkdownMath.tsx`).
 * Consumes `@xiaoran7/agenthub-remote-core/chat-ux` (`normalizeLatexDelimiters`) so
 * `\[...\]`, `\(...\)`, `$$...$$`, and `$...$` render identically across local Osmat
 * chats and remote AgentHub transcripts with zero initial-bundle overhead.
 * Author: Tanner
 */
import { memo, useEffect, useState, type ReactNode } from 'react';
import { normalizeLatexDelimiters } from '@xiaoran7/agenthub-remote-core/chat-ux';

export { normalizeLatexDelimiters };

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

/**
 * Extracts a standalone display-math block (`$$...$$`) if the entire block is wrapped in `$$`.
 */
export function extractDisplayMathBody(block: string): string | null {
  const trimmed = block.trim();
  if (!trimmed.startsWith('$$') || !trimmed.endsWith('$$') || trimmed.length < 5) {
    return null;
  }
  const inner = trimmed.slice(2, -2).trim();
  return inner.length > 0 ? inner : null;
}

/**
 * Extracts the LaTeX body from a matched inline math token (`$$...$$` or `$...$`),
 * returning `null` for empty spans or pure numbers (e.g. `$10,000$`, `$$100$$`).
 */
export function extractInlineMathBody(raw: string): string | null {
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

/**
 * Inline `$$...$$` / `$...$` matcher rejecting currency literals like `$10`, `$50.00`,
 * CJK prices (`$10元`, `$10，`, `$10-$20`, `$10/月`), or escaped `\$` even when followed
 * later on the same line by real math `$f^*(x)$` or `$$E=mc^2$$`.
 * IMPORTANT: Must contain NO capturing groups so `INLINE_TOKEN_SOURCE` positional groups
 * in `MarkdownCodeAndBlocks.tsx` do not shift.
 */
const INLINE_MATH_RE =
  /(?:(?<!\\)(?<!\$)\$\$(?!\$)(?:\\.|[^$\\\n])+?(?<!\\)(?<!\$)\$\$(?!\$)|(?<!\\)(?<!\$)\$(?!\$)(?!\s)(?!\d[\d,.]*(?:(?:\s*[-–—~～/]\s*\$)|(?:[-–~～]\d[\d,.]*)?(?:\/[\u3400-\u9fff]|(?:[kKmMbB]|USD|usd|\/[a-zA-Z]{2,})?[,.;:!?)}\]]?(?:\s*[\u3000-\u303f\u3400-\u9fff\uff00-\uffef\u2013\u2014\u2018\u2019\u201c\u201d\u2026]|\s+[a-zA-Z]|\s*$))))(?:\\.|[^$\\\n])+?(?<!\s)(?<!\\)\$(?!\d))/g;
export const INLINE_MATH_TOKEN_SOURCE = INLINE_MATH_RE.source;

export function splitInlineMathSegments(
  text: string,
): Array<{ type: 'text' | 'math'; value: string }> | null {
  if (!text.includes('$')) return null;
  const segments: Array<{ type: 'text' | 'math'; value: string }> = [];
  INLINE_MATH_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_MATH_RE.exec(text)) !== null) {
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

export function renderTextWithInlineMath(
  plain: string,
  renderPlain: (segment: string, key: string) => ReactNode,
  keyPrefix: string,
): ReactNode {
  const parts = splitInlineMathSegments(plain);
  if (!parts) return renderPlain(plain, `${keyPrefix}-p`);
  return parts.map((part, idx) =>
    part.type === 'math' ? (
      <MathFormula key={`${keyPrefix}-m-${idx}`} tex={part.value} />
    ) : (
      <span key={`${keyPrefix}-t-${idx}`}>{renderPlain(part.value, `${keyPrefix}-tp-${idx}`)}</span>
    ),
  );
}
