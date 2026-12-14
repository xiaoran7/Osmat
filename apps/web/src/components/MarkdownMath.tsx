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
      // @ts-expect-error Vite handles CSS side-effect dynamic imports at bundle time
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
 * Inline `$...$` matcher rejecting currency literals like `$10`, `$50.00`, or escaped `\$`
 * even when followed later on the same line by real math `$f^*(x)$`.
 */
export const INLINE_MATH_TOKEN_SOURCE =
  '(?<!\\\\)\\$(?!\\s)(?!\\d[\\d,.]*(?:[,.;:!?)}\\]]?(?:\\s+[a-zA-Z\\u4e00-\\u9fff]|\\s*$)))(?:\\\\.|[^$\\n])+?(?<!\\s)(?<!\\\\)\\$(?!\\d)';

const INLINE_MATH_RE =
  /(?<!\\)\$(?!\s)(?!\d[\d,.]*(?:[,.;:!?)}\]]?(?:\s+[a-zA-Z\u4e00-\u9fff]|\s*$)))((?:\\.|[^$\n])+?)(?<!\s)(?<!\\)\$(?!\d)/g;

export function splitInlineMathSegments(
  text: string,
): Array<{ type: 'text' | 'math'; value: string }> | null {
  if (!text.includes('$')) return null;
  const segments: Array<{ type: 'text' | 'math'; value: string }> = [];
  INLINE_MATH_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_MATH_RE.exec(text)) !== null) {
    const body = match[1]?.trim() ?? '';
    // Reject obvious currency / empty spans like "$10 and $20"
    if (!body || /^\d[\d,.\s]*$/.test(body)) continue;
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
