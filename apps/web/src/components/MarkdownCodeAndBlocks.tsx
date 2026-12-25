/**
 * Osmat v2.4.4 — Inline GFM Renderer, Safe Links, Clipboard & Memoized Block Elements (`MarkdownCodeAndBlocks.tsx`).
 * - Blocks protocol-relative `//host` & `/\host` + dangerous schemes (`file:`, `javascript:`, `data:`, `vbscript:`)
 * - Prevents nested `<a>` inside Markdown link labels (`inLink` guard)
 * - Syncs per-block code wrap toggle cleanly with `:root[data-wrap-code]` without `!important` deadlocks
 * Author: Tanner
 */
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useI18n } from '../i18n/messages';
import { annotateUnifiedLines } from '../lib/universalDiffParser';
import { localPageUrl } from '../utils/externalLinks';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import { IconMonitor } from './Icons';
import { MarkdownFileLink, isInlineFilePath, windowsFilePath } from './MarkdownFileLink';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';
import {
  EXTENDED_LANG_LABELS,
  MarkdownSafeImage,
  highlightCodeTokens,
  isGfmSeparatorRow,
  parseColumnAlign,
  renderNestedListTree,
  splitMarkdownBlocks,
  splitTableCells,
} from './MarkdownExtras';
import {
  extractDisplayMathBody,
  INLINE_MATH_TOKEN_SOURCE,
  MathFormula,
} from './MarkdownMath';

interface AndroidClipboardWindow {
  OsmatAndroidBridge?: {
    copyToClipboard?: (label: string, text: string) => boolean;
    performHaptic?: (kind: string) => void;
  };
}

export async function copyTextUniversal(text: string, label = 'Osmat'): Promise<boolean> {
  if (!text) return false;
  try {
    const bridge = (window as unknown as AndroidClipboardWindow).OsmatAndroidBridge;
    if (bridge?.copyToClipboard && bridge.copyToClipboard(label, text)) {
      triggerTactileFeedback('confirm');
      return true;
    }
  } catch { /* fall through */ }
  try {
    await navigator.clipboard.writeText(text);
    triggerTactileFeedback('confirm');
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) triggerTactileFeedback('confirm');
      return ok;
    } catch {
      return false;
    }
  }
}

const ALERT_META: Record<string, { zh: string; en: string; tone: 'note' | 'tip' | 'important' | 'warning' | 'caution' }> = {
  NOTE: { zh: '说明', en: 'Note', tone: 'note' },
  TIP: { zh: '实用建议', en: 'Tip', tone: 'tip' },
  IMPORTANT: { zh: '关键提示', en: 'Important', tone: 'important' },
  WARNING: { zh: '注意事项', en: 'Warning', tone: 'warning' },
  CAUTION: { zh: '高风险操作', en: 'Caution', tone: 'caution' },
};

const FIND_REGEX_CACHE = new Map<string, { re: RegExp; lower: string }>();

function getFindMatcher(q: string): { re: RegExp; lower: string } {
  let cached = FIND_REGEX_CACHE.get(q);
  if (!cached) {
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cached = { re: new RegExp(`(${escaped})`, 'gi'), lower: q.toLowerCase() };
    if (FIND_REGEX_CACHE.size >= 16) {
      const oldest = FIND_REGEX_CACHE.keys().next().value;
      if (oldest !== undefined) FIND_REGEX_CACHE.delete(oldest);
    }
    FIND_REGEX_CACHE.set(q, cached);
  }
  return cached;
}

export function highlightFind(text: string, query: string, keyBase: string): ReactNode {
  const q = query.trim();
  if (!q || !text) return text;
  const { re, lower } = getFindMatcher(q);
  return text.split(re).map((part, idx) =>
    part.toLowerCase() === lower
      ? <mark key={`${keyBase}-m-${idx}`} className="chat-find-mark">{part}</mark>
      : part,
  );
}

export const RemoteLinkContext = createContext<{ runnerId: string; showPage: (url: string) => void } | null>(null);

function SessionLink({ href, children }: { href: string; children: ReactNode }) {
  const remote = useContext(RemoteLinkContext);
  const { locale } = useI18n();
  if (/^\/?[a-z]:[\\/]/i.test(href)) {
    const path = windowsFilePath(href);
    return path
      ? <MarkdownFileLink path={path} runnerId={remote?.runnerId} copy={copyTextUniversal}>{children}</MarkdownFileLink>
      : <span>{children}</span>;
  }
  const local = localPageUrl(href);
  if (local && remote) {
    return (
      <button type="button" className="md-link md-device-link" aria-haspopup="dialog"
        title={locale === 'en' ? 'Local page on the session computer' : '会话电脑上的本地网页'}
        onClick={() => remote.showPage(local)}>
        {children}<IconMonitor size={13} />
      </button>
    );
  }
  return <a href={local ?? href} target="_blank" rel="noopener noreferrer" className="md-link">{children}</a>;
}

export function isSafeHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed) return false;
  if (/^(?:javascript|vbscript|data|file):/i.test(trimmed)) return false;
  return /^(https?:\/\/|mailto:|\/(?!\/|\\)|#)/i.test(trimmed);
}

export function isSafeImageSrc(rawSrc: string): boolean {
  const trimmed = rawSrc.trim();
  if (!isSafeHref(trimmed)) return false;
  return /^(https?:\/\/|\/(?!\/|\\))/i.test(trimmed);
}

const MD_IMAGE_TOKEN_SOURCE = '!\\[([^\\]\\n]*)\\]\\(((?:[^()\\s]|\\([^()\\s]*\\))+)\\)';
const MD_LINK_TOKEN_SOURCE = '\\[([^\\]\\n]+)\\]\\((<[^<>\\n]+>|(?:\\/?[a-zA-Z]:[\\\\/][^()\\n]+)|(?:[^()\\s]|\\([^()\\s]*\\))+)\\)';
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
  '\\bhttps?:\\/\\/[^\\s<>()]+(?:\\([^\\s<>()]*\\)|[^\\s<>().,!?;:\'"\\]}])',
].join('|');

const INLINE_TOKEN_POOL: readonly RegExp[] = [
  new RegExp(INLINE_TOKEN_SOURCE, 'g'),
  new RegExp(INLINE_TOKEN_SOURCE, 'g'),
  new RegExp(INLINE_TOKEN_SOURCE, 'g'),
  new RegExp(INLINE_TOKEN_SOURCE, 'g'),
];

function inlineCode(text: string, query: string, key: string) {
  const path = isInlineFilePath(text);
  return (
    <code key={key} className={path ? 'md-inline-code md-path-pill' : 'md-inline-code'}>
      {path && !query
        ? text.split(/(?<=[\\/])/).map((part, index) => index ? [<wbr key={index} />, part] : part)
        : highlightFind(text, query, key)}
    </code>
  );
}

export function renderInlineMarkdown(
  text: string,
  findQuery: string,
  keyPrefix: string,
  depth = 0,
  inLink = false,
): ReactNode {
  if (!text) return null;
  if (depth > 3) return highlightFind(text, findQuery, keyPrefix);

  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  const regex = INLINE_TOKEN_POOL[depth]!;
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  let seq = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const plain = text.slice(lastIndex, match.index);
      const k = `${keyPrefix}-t-${seq++}`;
      nodes.push(findQuery ? <span key={k}>{highlightFind(plain, findQuery, `${k}-f`)}</span> : plain);
    }
    const raw = match[0];
    if (match[1] && match[2] !== undefined) {
      let inner = match[2];
      if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && /[^\s]/.test(inner)) {
        inner = inner.slice(1, -1);
      }
      nodes.push(inlineCode(inner, findQuery, `${keyPrefix}-cm-${seq++}`));
    } else if (raw.startsWith('`') && raw.endsWith('`') && raw.length >= 2) {
      nodes.push(inlineCode(raw.slice(1, -1), findQuery, `${keyPrefix}-c-${seq++}`));
    } else if (match[3] !== undefined) {
      const escapedChar = match[3];
      const k = `${keyPrefix}-esc-${seq++}`;
      nodes.push(findQuery ? <span key={k}>{highlightFind(escapedChar, findQuery, `${k}-f`)}</span> : escapedChar);
    } else if (raw.startsWith('$') && raw.endsWith('$') && raw.length >= 3) {
      const tex = raw.slice(1, -1).trim();
      if (tex && !/^\d[\d,.\s]*$/.test(tex)) {
        nodes.push(<MathFormula key={`${keyPrefix}-math-${seq++}`} tex={tex} />);
      } else {
        const k = `${keyPrefix}-mt-${seq++}`;
        nodes.push(findQuery ? <span key={k}>{highlightFind(raw, findQuery, `${k}-f`)}</span> : raw);
      }
    } else if (/^<br\s*\/?>$/i.test(raw)) {
      nodes.push(<br key={`${keyPrefix}-br-${seq++}`} />);
    } else if (match[4] !== undefined) {
      nodes.push(<kbd key={`${keyPrefix}-kbd-${seq++}`} className="md-kbd">{highlightFind(match[4], findQuery, `${keyPrefix}-kbdf-${seq}`)}</kbd>);
    } else if (match[5] !== undefined) {
      nodes.push(<sup key={`${keyPrefix}-sup-${seq++}`}>{renderInlineMarkdown(match[5], findQuery, `${keyPrefix}-supi-${seq}`, depth + 1, inLink)}</sup>);
    } else if (match[6] !== undefined) {
      nodes.push(<sub key={`${keyPrefix}-sub-${seq++}`}>{renderInlineMarkdown(match[6], findQuery, `${keyPrefix}-subi-${seq}`, depth + 1, inLink)}</sub>);
    } else if (raw.startsWith('![') && match[8]) {
      const alt = match[7] ?? '';
      const src = match[8];
      if (isSafeImageSrc(src)) {
        nodes.push(<MarkdownSafeImage key={`${keyPrefix}-img-${seq++}`} src={src} alt={alt} />);
      } else {
        nodes.push(<span key={`${keyPrefix}-imgs-${seq++}`}>{alt || src}</span>);
      }
    } else if ((raw.startsWith('***') && raw.endsWith('***') && raw.length >= 6) || (raw.startsWith('___') && raw.endsWith('___') && raw.length >= 6)) {
      nodes.push(
        <strong key={`${keyPrefix}-bi-${seq++}`}>
          <em>{renderInlineMarkdown(raw.slice(3, -3), findQuery, `${keyPrefix}-bii-${seq}`, depth + 1, inLink)}</em>
        </strong>,
      );
    } else if ((raw.startsWith('**') && raw.endsWith('**') && raw.length >= 4) || (raw.startsWith('__') && raw.endsWith('__') && raw.length >= 4)) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${seq++}`}>
          {renderInlineMarkdown(raw.slice(2, -2), findQuery, `${keyPrefix}-bi-${seq}`, depth + 1, inLink)}
        </strong>,
      );
    } else if (raw.startsWith('~~') && raw.endsWith('~~') && raw.length >= 4) {
      nodes.push(
        <del key={`${keyPrefix}-d-${seq++}`}>
          {renderInlineMarkdown(raw.slice(2, -2), findQuery, `${keyPrefix}-di-${seq}`, depth + 1, inLink)}
        </del>,
      );
    } else if (raw.startsWith('==') && raw.endsWith('==') && raw.length >= 4) {
      nodes.push(
        <mark key={`${keyPrefix}-mk-${seq++}`} className="md-mark">
          {renderInlineMarkdown(raw.slice(2, -2), findQuery, `${keyPrefix}-mki-${seq}`, depth + 1, inLink)}
        </mark>,
      );
    } else if (raw.startsWith('[') && match[9] && match[10]) {
      const label = match[9];
      const href = match[10].replace(/^<(.+)>$/, '$1');
      if (!inLink && (isSafeHref(href) || /^[a-z]:[\\/]/i.test(href))) {
        nodes.push(
          <SessionLink key={`${keyPrefix}-a-${seq++}`} href={href}>
            {renderInlineMarkdown(label, findQuery, `${keyPrefix}-ai-${seq}`, depth + 1, true)}
          </SessionLink>,
        );
      } else {
        nodes.push(
          <span key={`${keyPrefix}-as-${seq++}`}>
            {renderInlineMarkdown(label, findQuery, `${keyPrefix}-asf-${seq}`, depth + 1, inLink)}
          </span>,
        );
      }
    } else if (match[11]) {
      const href = match[11];
      const label = href.replace(/^mailto:/i, '');
      if (!inLink && isSafeHref(href)) {
        nodes.push(
          <SessionLink key={`${keyPrefix}-al-${seq++}`} href={href}>
            {highlightFind(label, findQuery, `${keyPrefix}-alf-${seq}`)}
          </SessionLink>,
        );
      } else {
        nodes.push(<span key={`${keyPrefix}-als-${seq++}`}>{highlightFind(label, findQuery, `${keyPrefix}-alsf-${seq}`)}</span>);
      }
    } else if ((raw.startsWith('*') && raw.endsWith('*') && raw.length >= 3) || (raw.startsWith('_') && raw.endsWith('_') && raw.length >= 3)) {
      nodes.push(
        <em key={`${keyPrefix}-i-${seq++}`}>
          {renderInlineMarkdown(raw.slice(1, -1), findQuery, `${keyPrefix}-ii-${seq}`, depth + 1, inLink)}
        </em>,
      );
    } else if (/^https?:\/\//i.test(raw)) {
      if (!inLink && isSafeHref(raw)) {
        nodes.push(
          <SessionLink key={`${keyPrefix}-u-${seq++}`} href={raw}>
            {highlightFind(raw, findQuery, `${keyPrefix}-uf-${seq}`)}
          </SessionLink>,
        );
      } else {
        nodes.push(<span key={`${keyPrefix}-us-${seq++}`}>{highlightFind(raw, findQuery, `${keyPrefix}-usf-${seq}`)}</span>);
      }
    } else {
      nodes.push(<span key={`${keyPrefix}-r-${seq++}`}>{highlightFind(raw, findQuery, `${keyPrefix}-rf-${seq}`)}</span>);
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    const tail = text.slice(lastIndex);
    const k = `${keyPrefix}-tail-${seq}`;
    nodes.push(findQuery ? <span key={k}>{highlightFind(tail, findQuery, `${k}-f`)}</span> : tail);
  }
  return nodes;
}

/* Shared singleton observer for `:root[data-wrap-code]` */
const wrapSubscribers = new Set<() => void>();
let wrapObserver: MutationObserver | null = null;
const narrowScreen = typeof window !== 'undefined' ? window.matchMedia?.('(max-width: 700px)') : undefined;

function subscribeGlobalWrapCode(cb: () => void): () => void {
  wrapSubscribers.add(cb);
  narrowScreen?.addEventListener('change', cb);
  if (!wrapObserver && typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
    wrapObserver = new MutationObserver(() => {
      for (const fn of wrapSubscribers) fn();
    });
    wrapObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-wrap-code'],
    });
  }
  return () => {
    wrapSubscribers.delete(cb);
    narrowScreen?.removeEventListener('change', cb);
    if (wrapSubscribers.size === 0 && wrapObserver) {
      wrapObserver.disconnect();
      wrapObserver = null;
    }
  };
}

function getGlobalWrapCodeSnapshot() {
  const mode = document.documentElement.dataset.wrapCode;
  return mode === 'always' || mode === 'never' ? mode : narrowScreen?.matches ? 'narrow' : 'wide';
}

const MAX_HIGHLIGHT_CACHE = 128;
const MAX_HIGHLIGHT_CACHE_CHARS = 24_000;
const highlightTokensCache = new Map<string, Exclude<ReturnType<typeof highlightCodeTokens>, null>>();

function getCachedHighlightedTokens(code: string, cleanLang: string): ReturnType<typeof highlightCodeTokens> {
  if (code.length > MAX_HIGHLIGHT_CACHE_CHARS) return highlightCodeTokens(code, cleanLang);
  const key = `${cleanLang}\0${code}`;
  const hit = highlightTokensCache.get(key);
  if (hit) {
    highlightTokensCache.delete(key);
    highlightTokensCache.set(key, hit);
    return hit;
  }
  const nodes = highlightCodeTokens(code, cleanLang);
  if (nodes === null) return null;
  highlightTokensCache.set(key, nodes);
  if (highlightTokensCache.size > MAX_HIGHLIGHT_CACHE) {
    const oldest = highlightTokensCache.keys().next().value;
    if (oldest !== undefined) highlightTokensCache.delete(oldest);
  }
  return nodes;
}

function countLinesFast(text: string): number {
  if (!text) return 1;
  let count = 1;
  let idx = text.indexOf('\n');
  while (idx !== -1) {
    count += 1;
    idx = text.indexOf('\n', idx + 1);
  }
  return count;
}

export const FencedCodeBlock = memo(function FencedCodeBlock({
  lang,
  code,
  isStreaming,
  findQuery,
}: {
  lang: string;
  code: string;
  isStreaming: boolean;
  findQuery: string;
}) {
  const { locale, t } = useI18n();
  const globalWrap = useSyncExternalStore(subscribeGlobalWrapCode, getGlobalWrapCodeSnapshot, () => 'wide');
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => () => { if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current); }, []);
  const [wrapOverride, setWrapOverride] = useState<boolean | null>(null);

  useEffect(() => {
    setWrapOverride(null);
  }, [globalWrap]);

  const cleanLang = lang.trim().toLowerCase().split(/\s+/)[0] ?? '';
  const displayLang = EXTENDED_LANG_LABELS[cleanLang] ?? (cleanLang || (locale === 'en' ? 'Text' : '文本'));
  const isDiff = cleanLang === 'diff' || cleanLang === 'patch';
  const annotatedDiffLines = useMemo(
    () => (isDiff ? annotateUnifiedLines(code.split('\n')).lines : null),
    [isDiff, code],
  );
  const hasFindHit = Boolean(findQuery && code.toLowerCase().includes(findQuery.toLowerCase()));
  const highlightedNodes = useMemo(
    () => (!isStreaming && !isDiff && !hasFindHit ? getCachedHighlightedTokens(code, cleanLang) : null),
    [isStreaming, isDiff, hasFindHit, code, cleanLang],
  );
  const lineCount = annotatedDiffLines ? annotatedDiffLines.length : countLinesFast(code);
  const autoWrap = globalWrap === 'narrow' && !isDiff && !/^(logs?|csv|tsv|console|output)$/.test(cleanLang)
    && lineCount <= 16 && code.length <= 1200 && !/\t|[^\n]{241}/.test(code);
  const wrapped = wrapOverride ?? (globalWrap === 'always' || autoWrap);
  const [expandedLong, setExpandedLong] = useState(false);
  const isLongCode = !isStreaming && lineCount > 36;
  const linesLabel =
    locale === 'en'
      ? `${lineCount} line${lineCount === 1 ? '' : 's'}${isStreaming ? ' · streaming…' : ''}`
      : `${lineCount} 行${isStreaming ? ' · 生成中…' : ''}`;

  return (
    <div className={`md-code-card${wrapped ? ' is-wrapped' : ''}${expandedLong ? ' is-expanded' : ''}`}>
      <div className="md-code-head">
        <span className="md-code-meta">
          <span className="md-code-lang">{displayLang}</span>
          <span className="md-code-lines tabular">{linesLabel}</span>
        </span>
        <span className="md-code-actions">
          {isLongCode ? (
            <button
              type="button"
              className="remote-card-mini-copy"
              aria-expanded={expandedLong}
              onClick={() => setExpandedLong((prev) => !prev)}
            >
              <span>{expandedLong ? (locale === 'en' ? 'Collapse' : '收起') : (locale === 'en' ? 'Expand' : '展开')}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="remote-card-mini-copy"
            aria-pressed={wrapped}
            onClick={() => setWrapOverride(!wrapped)}
          >
            <span>{wrapped ? t.unwrapBtn : t.wrapBtn}</span>
          </button>
          <button
            type="button"
            className={`remote-card-mini-copy${copied ? ' is-copied' : ''}`}
            onClick={() => void copyTextUniversal(code, displayLang).then((ok) => {
              if (ok) {
                setCopied(true);
                if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
              }
            })}
          >
            <span>{copied ? t.copiedBtn : t.copyBtn}</span>
          </button>
        </span>
      </div>
      <ScrollableCodeRegion
        className={wrapped ? 'is-wrapped' : undefined}
        aria-label={isDiff
          ? (locale === 'en' ? 'Diff block' : '差异代码块')
          : (locale === 'en' ? `${displayLang} code block` : `${displayLang} 代码块`)}
      >
        <code>
          {annotatedDiffLines
            ? annotatedDiffLines.map((ln, idx) => {
                const kindCls =
                  ln.kind === 'add'
                    ? ' add'
                    : ln.kind === 'del'
                      ? ' del'
                      : ln.kind === 'hunk'
                        ? ' hunk'
                        : '';
                return (
                  <span
                    key={idx}
                    className={`md-diff-line${kindCls}`}
                  >
                    {highlightFind(ln.text, findQuery, `dl-${idx}`)}
                    {idx < annotatedDiffLines.length - 1 ? '\n' : null}
                  </span>
                );
              })
            : (highlightedNodes ?? highlightFind(code, findQuery, 'code'))}
        </code>
      </ScrollableCodeRegion>
    </div>
  );
});

export const MarkdownBlockItem = memo(function MarkdownBlockItem({
  block,
  findQuery,
  blockKey,
  isStreaming,
  nestDepth = 0,
}: {
  block: string;
  findQuery: string;
  blockKey: string;
  isStreaming: boolean;
  nestDepth?: number;
}) {
  const { locale } = useI18n();
  const trimmed = block.trimStart();

  const detailsMatch = /^<details(?:\s+open)?(?:\s[^>]*)?>\s*([\s\S]*?)(?:<\/details>\s*)?$/i.exec(trimmed);
  if (detailsMatch && nestDepth < 2) {
    const innerRaw = (detailsMatch[1] ?? '').trim();
    const summaryHit = /^<summary>([\s\S]*?)<\/summary>\s*([\s\S]*)$/i.exec(innerRaw);
    const summaryText = summaryHit ? summaryHit[1]!.trim() : (locale === 'en' ? 'Details' : '展开详情');
    const bodyMd = summaryHit ? summaryHit[2]!.trim() : innerRaw;
    const innerBlocks = bodyMd ? splitMarkdownBlocks(bodyMd) : [];
    const defaultOpen = /^<details\b[^>]*\bopen\b/i.test(trimmed);
    return (
      <details className="md-details" open={defaultOpen || undefined}>
        <summary className="md-details-summary">
          {renderInlineMarkdown(summaryText, findQuery, `${blockKey}-ds`)}
        </summary>
        {innerBlocks.length > 0 ? (
          <div className="md-details-body">
            {innerBlocks.map((ib, idx) => (
              <MarkdownBlockItem
                key={`${blockKey}-db-${idx}`}
                block={ib}
                findQuery={findQuery}
                blockKey={`${blockKey}-db-${idx}`}
                isStreaming={isStreaming && idx === innerBlocks.length - 1}
                nestDepth={nestDepth + 1}
              />
            ))}
          </div>
        ) : null}
      </details>
    );
  }

  const fenceStart = /^(`{3,}|~{3,})([^\n]*)\n?([\s\S]*)$/.exec(trimmed);
  if (fenceStart) {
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
    return (
      <FencedCodeBlock
        lang={lang}
        code={body}
        isStreaming={isStreaming && !isValidClosingFence}
        findQuery={findQuery}
      />
    );
  }

  const displayMathBody = extractDisplayMathBody(trimmed);
  if (displayMathBody) {
    return (
      <div className="md-math-block-wrap">
        <MathFormula tex={displayMathBody} display />
      </div>
    );
  }

  if (/^(?:---|\*\*\*|___)\s*$/.test(trimmed)) {
    return <hr className="md-hr" />;
  }

  const hMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
  if (hMatch) {
    const level = hMatch[1]!.length;
    const content = (
      <>
        {renderInlineMarkdown(hMatch[2]!, findQuery, `${blockKey}-h`)}
      </>
    );
    if (level === 1) return <h1 className="md-h1">{content}</h1>;
    if (level === 2) return <h2 className="md-h2">{content}</h2>;
    if (level === 3) return <h3 className="md-h3">{content}</h3>;
    return <h4 className="md-h4">{content}</h4>;
  }

  const lines = block.split('\n');

  if (lines.length >= 2 && lines[0]!.includes('|') && isGfmSeparatorRow(lines[1]!)) {
    const headers = splitTableCells(lines[0]!);
    const aligns = splitTableCells(lines[1]!).map(parseColumnAlign);
    const rows = lines.slice(2).filter((l) => l.trim().includes('|')).map(splitTableCells);
    return (
      <div
        className="remote-md-table-wrapper"
        role="region"
        tabIndex={0}
        aria-label={locale === 'en' ? 'Data table' : '数据表格'}
      >
        <table className="remote-md-table">
          <thead>
            <tr>
              {headers.map((h, ci) => (
                <th key={ci} scope="col" style={{ textAlign: aligns[ci] ?? 'left' }}>
                  {renderInlineMarkdown(h, findQuery, `${blockKey}-th-${ci}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, ri) => (
              <tr key={ri}>
                {headers.map((_, ci) => {
                  const cell = r[ci] ?? '';
                  const isNumeric = /^[$¥€+-]?\d[\d,.%\s/-]*$/.test(cell);
                  return (
                    <td
                      key={ci}
                      className={isNumeric ? 'tabular' : undefined}
                      style={{ textAlign: aligns[ci] ?? 'left' }}
                    >
                      {renderInlineMarkdown(cell, findQuery, `${blockKey}-td-${ri}-${ci}`)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  if (lines.every((l) => l.trimStart().startsWith('>') || !l.trim())) {
    const stripped = lines.map((l) => l.trimStart().replace(/^>\s?/, ''));
    const alertHit = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i.exec(stripped[0] ?? '');
    if (alertHit) {
      const key = alertHit[1]!.toUpperCase();
      const meta = ALERT_META[key] ?? ALERT_META.NOTE!;
      const rest = [alertHit[2], ...stripped.slice(1)].filter((s) => s !== undefined && s !== '').join('\n');
      const innerAlertBlocks = rest && nestDepth < 2 ? splitMarkdownBlocks(rest) : [];
      return (
        <aside className={`md-alert md-alert-${meta.tone}`} role="note">
          <div className="md-alert-title">{locale === 'en' ? meta.en : meta.zh}</div>
          {innerAlertBlocks.length > 0 ? (
            <div className="md-alert-body">
              {innerAlertBlocks.map((ib, idx) => (
                <MarkdownBlockItem
                  key={`${blockKey}-ab-${idx}`}
                  block={ib}
                  findQuery={findQuery}
                  blockKey={`${blockKey}-ab-${idx}`}
                  isStreaming={isStreaming && idx === innerAlertBlocks.length - 1}
                  nestDepth={nestDepth + 1}
                />
              ))}
            </div>
          ) : rest ? (
            <div className="md-alert-body">
              {renderInlineMarkdown(rest, findQuery, `${blockKey}-al`)}
            </div>
          ) : null}
        </aside>
      );
    }
    const innerQuoteText = stripped.join('\n').trim();
    const innerQuoteBlocks = innerQuoteText && nestDepth < 2 ? splitMarkdownBlocks(innerQuoteText) : [];
    return (
      <blockquote className="md-blockquote">
        {innerQuoteBlocks.length > 0 ? (
          innerQuoteBlocks.map((ib, idx) => (
            <MarkdownBlockItem
              key={`${blockKey}-qb-${idx}`}
              block={ib}
              findQuery={findQuery}
              blockKey={`${blockKey}-qb-${idx}`}
              isStreaming={isStreaming && idx === innerQuoteBlocks.length - 1}
              nestDepth={nestDepth + 1}
            />
          ))
        ) : (
          <>
            {renderInlineMarkdown(innerQuoteText, findQuery, `${blockKey}-bq`)}
          </>
        )}
      </blockquote>
    );
  }

  if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[0] ?? '')) {
    return (
      <>
        {renderNestedListTree(
          lines,
          (txt, kp) => renderInlineMarkdown(txt, findQuery, kp),
          blockKey,
        )}
      </>
    );
  }

  return (
    <p className="md-paragraph">
      {renderInlineMarkdown(block, findQuery, `${blockKey}-p`)}
    </p>
  );
});
