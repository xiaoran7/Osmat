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
import { forEachChatFindMatch, hasChatFindMatch } from '../utils/chatFindMatch';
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
  splitTableCells,
} from './MarkdownExtras';
import { NestedMarkdownBody } from './NestedMarkdownBody';
import {
  getCodePreviewKind,
  MarkdownCodePreview,
} from './MarkdownCodePreview';
import {
  extractDisplayMathBody,
  MathFormula,
} from './MarkdownMath';
import {
  parseFencedCodeBlock,
  scanInlineMarkdown,
} from './markdownInlineParser';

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

export function highlightFind(text: string, query: string, keyBase: string): ReactNode {
  const q = query.trim();
  if (!q || !text) return text;
  const nodes: ReactNode[] = [];
  let lastEnd = 0;
  let matchIdx = 0;
  forEachChatFindMatch(text, q, (start, end) => {
    if (start > lastEnd) {
      nodes.push(text.slice(lastEnd, start));
    }
    nodes.push(
      <mark key={`${keyBase}-m-${matchIdx++}`} className="chat-find-mark">
        {text.slice(start, end)}
      </mark>,
    );
    lastEnd = end;
  });
  if (matchIdx === 0) return text;
  if (lastEnd < text.length) {
    nodes.push(text.slice(lastEnd));
  }
  return nodes;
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
  let seq = 0;

  scanInlineMarkdown(text, depth, (kind, value, extra) => {
    switch (kind) {
      case 'plain': {
        const k = `${keyPrefix}-t-${seq++}`;
        nodes.push(findQuery ? <span key={k}>{highlightFind(value, findQuery, `${k}-f`)}</span> : value);
        break;
      }
      case 'code':
        nodes.push(inlineCode(value, findQuery, `${keyPrefix}-c-${seq++}`));
        break;
      case 'escape': {
        const k = `${keyPrefix}-esc-${seq++}`;
        nodes.push(findQuery ? <span key={k}>{highlightFind(value, findQuery, `${k}-f`)}</span> : value);
        break;
      }
      case 'math':
        nodes.push(<MathFormula key={`${keyPrefix}-math-${seq++}`} tex={value} />);
        break;
      case 'mathText': {
        const k = `${keyPrefix}-mt-${seq++}`;
        nodes.push(findQuery ? <span key={k}>{highlightFind(value, findQuery, `${k}-f`)}</span> : value);
        break;
      }
      case 'br':
        nodes.push(<br key={`${keyPrefix}-br-${seq++}`} />);
        break;
      case 'kbd':
        nodes.push(<kbd key={`${keyPrefix}-kbd-${seq++}`} className="md-kbd">{highlightFind(value, findQuery, `${keyPrefix}-kbdf-${seq}`)}</kbd>);
        break;
      case 'sup':
        nodes.push(<sup key={`${keyPrefix}-sup-${seq++}`}>{renderInlineMarkdown(value, findQuery, `${keyPrefix}-supi-${seq}`, depth + 1, inLink)}</sup>);
        break;
      case 'sub':
        nodes.push(<sub key={`${keyPrefix}-sub-${seq++}`}>{renderInlineMarkdown(value, findQuery, `${keyPrefix}-subi-${seq}`, depth + 1, inLink)}</sub>);
        break;
      case 'image': {
        const src = extra ?? '';
        if (isSafeImageSrc(src)) {
          nodes.push(<MarkdownSafeImage key={`${keyPrefix}-img-${seq++}`} src={src} alt={value} />);
        } else {
          nodes.push(<span key={`${keyPrefix}-imgs-${seq++}`}>{value || src}</span>);
        }
        break;
      }
      case 'boldItalic':
        nodes.push(
          <strong key={`${keyPrefix}-bi-${seq++}`}>
            <em>{renderInlineMarkdown(value, findQuery, `${keyPrefix}-bii-${seq}`, depth + 1, inLink)}</em>
          </strong>,
        );
        break;
      case 'bold':
        nodes.push(
          <strong key={`${keyPrefix}-b-${seq++}`}>
            {renderInlineMarkdown(value, findQuery, `${keyPrefix}-bi-${seq}`, depth + 1, inLink)}
          </strong>,
        );
        break;
      case 'strike':
        nodes.push(
          <del key={`${keyPrefix}-d-${seq++}`}>
            {renderInlineMarkdown(value, findQuery, `${keyPrefix}-di-${seq}`, depth + 1, inLink)}
          </del>,
        );
        break;
      case 'mark':
        nodes.push(
          <mark key={`${keyPrefix}-mk-${seq++}`} className="md-mark">
            {renderInlineMarkdown(value, findQuery, `${keyPrefix}-mki-${seq}`, depth + 1, inLink)}
          </mark>,
        );
        break;
      case 'link': {
        const href = extra ?? '';
        if (!inLink && (isSafeHref(href) || /^[a-z]:[\\/]/i.test(href))) {
          nodes.push(
            <SessionLink key={`${keyPrefix}-a-${seq++}`} href={href}>
              {renderInlineMarkdown(value, findQuery, `${keyPrefix}-ai-${seq}`, depth + 1, true)}
            </SessionLink>,
          );
        } else {
          nodes.push(
            <span key={`${keyPrefix}-as-${seq++}`}>
              {renderInlineMarkdown(value, findQuery, `${keyPrefix}-asf-${seq}`, depth + 1, inLink)}
            </span>,
          );
        }
        break;
      }
      case 'autolink': {
        const href = extra ?? value;
        if (!inLink && isSafeHref(href)) {
          nodes.push(
            <SessionLink key={`${keyPrefix}-al-${seq++}`} href={href}>
              {highlightFind(value, findQuery, `${keyPrefix}-alf-${seq}`)}
            </SessionLink>,
          );
        } else {
          nodes.push(<span key={`${keyPrefix}-als-${seq++}`}>{highlightFind(value, findQuery, `${keyPrefix}-alsf-${seq}`)}</span>);
        }
        break;
      }
      case 'italic':
        nodes.push(
          <em key={`${keyPrefix}-i-${seq++}`}>
            {renderInlineMarkdown(value, findQuery, `${keyPrefix}-ii-${seq}`, depth + 1, inLink)}
          </em>,
        );
        break;
      case 'url':
        if (!inLink && isSafeHref(value)) {
          nodes.push(
            <SessionLink key={`${keyPrefix}-u-${seq++}`} href={value}>
              {highlightFind(value, findQuery, `${keyPrefix}-uf-${seq}`)}
            </SessionLink>,
          );
        } else {
          nodes.push(<span key={`${keyPrefix}-us-${seq++}`}>{highlightFind(value, findQuery, `${keyPrefix}-usf-${seq}`)}</span>);
        }
        break;
      case 'raw':
        nodes.push(<span key={`${keyPrefix}-r-${seq++}`}>{highlightFind(value, findQuery, `${keyPrefix}-rf-${seq}`)}</span>);
        break;
    }
  });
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
  const previewKind = getCodePreviewKind(cleanLang);
  const defaultPreviewMode = previewKind === 'mermaid' || previewKind === 'svg';
  const [previewOverride, setPreviewOverride] = useState<boolean | null>(null);
  const isDiff = cleanLang === 'diff' || cleanLang === 'patch';
  const annotatedDiffLines = useMemo(
    () => (isDiff ? annotateUnifiedLines(code.split('\n')).lines : null),
    [isDiff, code],
  );
  const hasFindHit = Boolean(findQuery && hasChatFindMatch(code, findQuery));
  useEffect(() => {
    setPreviewOverride(null);
  }, [previewKind]);
  const canPreview = previewKind !== null && !isStreaming && !hasFindHit;
  const previewMode = previewOverride ?? defaultPreviewMode;
  const showPreview = canPreview && previewMode;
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

  const codeRegion = (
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
  );

  return (
    <div className={`md-code-card${wrapped ? ' is-wrapped' : ''}${expandedLong ? ' is-expanded' : ''}`}>
      <div className="md-code-head">
        <span className="md-code-meta">
          <span className="md-code-lang">{displayLang}</span>
          <span className="md-code-lines tabular">{linesLabel}</span>
        </span>
        <span className="md-code-actions">
          {canPreview ? (
            <button
              type="button"
              className={`remote-card-mini-copy${showPreview ? ' is-active' : ''}`}
              aria-pressed={showPreview}
              onClick={() => setPreviewOverride(!previewMode)}
            >
              <span>{showPreview ? t.codeBtn : t.previewBtn}</span>
            </button>
          ) : null}
          {!showPreview && isLongCode ? (
            <button
              type="button"
              className="remote-card-mini-copy"
              aria-expanded={expandedLong}
              onClick={() => setExpandedLong((prev) => !prev)}
            >
              <span>{expandedLong ? (locale === 'en' ? 'Collapse' : '收起') : (locale === 'en' ? 'Expand' : '展开')}</span>
            </button>
          ) : null}
          {!showPreview ? (
            <button
              type="button"
              className="remote-card-mini-copy"
              aria-pressed={wrapped}
              onClick={() => setWrapOverride(!wrapped)}
            >
              <span>{wrapped ? t.unwrapBtn : t.wrapBtn}</span>
            </button>
          ) : null}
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
      {showPreview && previewKind ? (
        <MarkdownCodePreview kind={previewKind} code={code} fallbackCode={codeRegion} />
      ) : codeRegion}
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
    const bodyMd = summaryHit ? summaryHit[2]!.trim() : innerRaw;
    const defaultOpen = /^<details\b[^>]*\bopen\b/i.test(trimmed);
    return (
      <details className="md-details" open={defaultOpen || undefined}>
        <summary className="md-details-summary">
          {summaryHit
            ? renderInlineMarkdown(summaryHit[1]!.trim(), findQuery, `${blockKey}-ds`)
            : (locale === 'en' ? 'Details' : '展开详情')}
        </summary>
        <NestedMarkdownBody
          content={bodyMd}
          findQuery={findQuery}
          keyBase={`${blockKey}-db-`}
          isStreaming={isStreaming}
          nestDepth={nestDepth}
          BlockComponent={MarkdownBlockItem}
          wrapperClassName="md-details-body"
        />
      </details>
    );
  }

  const fenced = parseFencedCodeBlock(trimmed);
  if (fenced) {
    return (
      <FencedCodeBlock
        lang={fenced.lang}
        code={fenced.code}
        isStreaming={isStreaming && !fenced.isValidClosingFence}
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
      return (
        <aside className={`md-alert md-alert-${meta.tone}`} role="note">
          <div className="md-alert-title">{locale === 'en' ? meta.en : meta.zh}</div>
          {rest.trim() && nestDepth < 2 ? (
            <NestedMarkdownBody
              content={rest}
              findQuery={findQuery}
              keyBase={`${blockKey}-ab-`}
              isStreaming={isStreaming}
              nestDepth={nestDepth}
              BlockComponent={MarkdownBlockItem}
              wrapperClassName="md-alert-body"
            />
          ) : rest ? (
            <div className="md-alert-body">
              {renderInlineMarkdown(rest, findQuery, `${blockKey}-al`)}
            </div>
          ) : null}
        </aside>
      );
    }
    const innerQuoteText = stripped.join('\n').trim();
    return (
      <blockquote className="md-blockquote">
        {innerQuoteText && nestDepth < 2 ? (
          <NestedMarkdownBody
            content={innerQuoteText}
            findQuery={findQuery}
            keyBase={`${blockKey}-qb-`}
            isStreaming={isStreaming}
            nestDepth={nestDepth}
            BlockComponent={MarkdownBlockItem}
          />
        ) : (
          renderInlineMarkdown(innerQuoteText, findQuery, `${blockKey}-bq`)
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
