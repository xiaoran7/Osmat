/**
 * Osmat — Lazy Inline Preview for Mermaid, SVG, and Sandboxed HTML Fenced Blocks (`MarkdownCodePreview.tsx`).
 * - Lazy-loads `mermaid` via dynamic `import('mermaid')` with `securityLevel: 'strict'` and `data-theme` sync
 * - Sanitizes `svg` through a strict DOM tag/attribute/URL allowlist before rendering
 * - Renders `html`/`htm` strictly inside `<iframe sandbox="">` (scripts disabled) with a strict CSP blocking external network resources
 * - Falls back cleanly to raw source with a concise localized notice on load/parse/sanitization failure
 * Author: Tanner
 */
import { memo, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useI18n } from '../i18n/messages';

export type CodePreviewKind = 'mermaid' | 'svg' | 'html';

export function getCodePreviewKind(cleanLang: string): CodePreviewKind | null {
  if (cleanLang === 'mermaid') return 'mermaid';
  if (cleanLang === 'svg') return 'svg';
  if (cleanLang === 'html' || cleanLang === 'htm') return 'html';
  return null;
}

export interface MermaidModule {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, text: string) => Promise<{ svg: string }>;
}

let cachedMermaid: MermaidModule | null = null;
let mermaidLoadPromise: Promise<MermaidModule | null> | null = null;
let mermaidLoaderOverride: (() => Promise<MermaidModule | null>) | null = null;
let mermaidRenderQueue: Promise<void> = Promise.resolve();
let mermaidRenderSeq = 0;

/** Test-only hook to override or reset the lazy Mermaid module loader. */
export function setMermaidLoaderForTest(loader: (() => Promise<MermaidModule | null>) | null): void {
  mermaidLoaderOverride = loader;
  cachedMermaid = null;
  mermaidLoadPromise = null;
}

export function ensureMermaidLoaded(): Promise<MermaidModule | null> {
  if (cachedMermaid) return Promise.resolve(cachedMermaid);
  if (!mermaidLoadPromise) {
    const load = mermaidLoaderOverride
      ? mermaidLoaderOverride()
      : import('mermaid').then((mod) => (mod.default ?? mod) as unknown as MermaidModule);
    mermaidLoadPromise = load
      .then((api) => {
        if (api) cachedMermaid = api;
        else mermaidLoadPromise = null;
        return api;
      })
      .catch(() => {
        mermaidLoadPromise = null;
        return null;
      });
  }
  return mermaidLoadPromise;
}

/* Shared singleton observer for `:root[data-theme]` */
const themeSubscribers = new Set<() => void>();
let themeObserver: MutationObserver | null = null;

function subscribeDocumentTheme(cb: () => void): () => void {
  themeSubscribers.add(cb);
  if (!themeObserver && typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
    themeObserver = new MutationObserver(() => {
      for (const fn of themeSubscribers) fn();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
  }
  return () => {
    themeSubscribers.delete(cb);
    if (themeSubscribers.size === 0 && themeObserver) {
      themeObserver.disconnect();
      themeObserver = null;
    }
  };
}

function getDocumentThemeSnapshot(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'light';
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

export function buildMermaidConfig(theme: 'light' | 'dark'): Record<string, unknown> {
  const isDark = theme === 'dark';
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    theme: 'base',
    themeVariables: isDark
      ? {
          darkMode: true,
          background: '#161c29',
          primaryColor: '#1e2637',
          primaryTextColor: '#f8fafc',
          primaryBorderColor: '#e08b52',
          secondaryColor: '#1c2434',
          secondaryTextColor: '#f8fafc',
          secondaryBorderColor: '#94a3b8',
          tertiaryColor: '#2b2016',
          tertiaryTextColor: '#f8fafc',
          tertiaryBorderColor: '#e08b52',
          lineColor: '#cbd5e1',
          textColor: '#f8fafc',
          mainBkg: '#1e2637',
          nodeBorder: '#94a3b8',
          clusterBkg: '#0e121b',
          clusterBorder: '#475569',
          edgeLabelBackground: '#161c29',
        }
      : {
          darkMode: false,
          background: '#ffffff',
          primaryColor: '#f7f9fc',
          primaryTextColor: '#121821',
          primaryBorderColor: '#b8591e',
          secondaryColor: '#eef2f7',
          secondaryTextColor: '#121821',
          secondaryBorderColor: '#64748b',
          tertiaryColor: '#faefe3',
          tertiaryTextColor: '#121821',
          tertiaryBorderColor: '#b8591e',
          lineColor: '#333e4f',
          textColor: '#121821',
          mainBkg: '#f7f9fc',
          nodeBorder: '#64748b',
          clusterBkg: '#f1f5f9',
          clusterBorder: '#94a3b8',
          edgeLabelBackground: '#ffffff',
        },
  };
}

const ALLOWED_SVG_TAGS = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'title', 'desc',
  'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textpath',
  'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern', 'marker',
  'filter', 'fegaussianblur', 'feoffset', 'feblend', 'fecolormatrix',
  'fecomponenttransfer', 'fecomposite', 'fedropshadow', 'feflood',
  'femerge', 'femergenode', 'femorphology', 'feturbulence',
]);

const ALLOWED_SVG_ATTRS = new Set([
  'viewbox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2',
  'cx', 'cy', 'r', 'rx', 'ry', 'd', 'points', 'transform', 'preserveaspectratio',
  'xmlns', 'xmlns:xlink', 'version', 'id', 'class', 'role', 'aria-label', 'aria-hidden', 'focusable',
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity',
  'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit',
  'opacity', 'color', 'display', 'visibility', 'overflow', 'clip-path', 'clip-rule',
  'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end', 'paint-order',
  'vector-effect', 'shape-rendering',
  'font-family', 'font-size', 'font-weight', 'font-style', 'text-anchor',
  'dominant-baseline', 'alignment-baseline', 'baseline-shift', 'letter-spacing',
  'word-spacing', 'dx', 'dy', 'rotate', 'textlength', 'lengthadjust',
  'offset', 'stop-color', 'stop-opacity', 'gradientunits', 'gradienttransform',
  'spreadmethod', 'fx', 'fy', 'fr', 'patternunits', 'patterncontentunits', 'patterntransform',
  'maskunits', 'maskcontentunits', 'clippathunits', 'filterunits', 'primitiveunits',
  'in', 'in2', 'result', 'stddeviation', 'mode', 'type', 'values', 'operator',
  'k1', 'k2', 'k3', 'k4', 'flood-color', 'flood-opacity',
  'refx', 'refy', 'markerwidth', 'markerheight', 'markerunits', 'orient',
  'href', 'xlink:href',
]);

const LOCAL_FRAGMENT_RE = /^#[A-Za-z_][\w:.-]*$/;
const URL_FUNC_RE = /url\s*\(([^)]*)\)/gi;
const DANGEROUS_SCHEME_RE = /(?:javascript|vbscript|data)\s*:/i;

function isSafeSvgAttribute(rawName: string, rawValue: string): boolean {
  const name = rawName.toLowerCase();
  if (name.startsWith('on') || name === 'style' || name === 'srcdoc') return false;
  if (!ALLOWED_SVG_ATTRS.has(name)) return false;

  const value = rawValue.trim();
  if (DANGEROUS_SCHEME_RE.test(value)) return false;

  if (name === 'href' || name === 'xlink:href') {
    return LOCAL_FRAGMENT_RE.test(value);
  }

  if (/url\s*\(/i.test(value)) {
    URL_FUNC_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = URL_FUNC_RE.exec(value)) !== null) {
      const inner = (match[1] ?? '').trim().replace(/^['"]|['"]$/g, '').trim();
      if (!LOCAL_FRAGMENT_RE.test(inner)) return false;
    }
  }
  return true;
}

function sanitizeSvgElement(el: Element): boolean {
  const tag = (el.localName || el.tagName || '').toLowerCase();
  if (!ALLOWED_SVG_TAGS.has(tag)) return false;

  const attrs = Array.from(el.attributes);
  for (const attr of attrs) {
    if (!isSafeSvgAttribute(attr.name, attr.value)) {
      el.removeAttribute(attr.name);
    }
  }

  const children = Array.from(el.childNodes);
  for (const child of children) {
    if (child.nodeType === 1) {
      if (!sanitizeSvgElement(child as Element)) {
        el.removeChild(child);
      }
    } else if (child.nodeType === 8 || child.nodeType === 7) {
      el.removeChild(child);
    }
  }
  return true;
}

/**
 * Strictly sanitizes raw SVG markup using a DOM allowlist.
 * Returns sanitized SVG markup string, or `null` if parsing fails, root is not `<svg>`,
 * or no allowed child content remains after stripping unsafe nodes.
 */
export function sanitizeSvgMarkup(
  rawSvg: string,
  parserCtor: typeof DOMParser | undefined = typeof DOMParser !== 'undefined' ? DOMParser : undefined,
): string | null {
  const trimmed = rawSvg.trim();
  if (!trimmed || !parserCtor) return null;

  let doc: Document;
  try {
    doc = new parserCtor().parseFromString(trimmed, 'image/svg+xml');
  } catch {
    return null;
  }

  if (doc.getElementsByTagName('parsererror').length > 0) return null;
  const root = doc.documentElement;
  if (!root || (root.localName || root.tagName || '').toLowerCase() !== 'svg') return null;

  sanitizeSvgElement(root);

  const hasContent = Array.from(root.childNodes).some(
    (node) => node.nodeType === 1 || (node.nodeType === 3 && (node.textContent ?? '').trim().length > 0),
  );
  if (!hasContent) return null;

  if (typeof XMLSerializer !== 'undefined') {
    return new XMLSerializer().serializeToString(root);
  }
  return root.outerHTML || null;
}

function PreviewErrorFallback({ message, fallbackCode }: { message: string; fallbackCode: ReactNode }) {
  return (
    <div className="md-code-preview-fallback">
      <div className="md-code-preview-error" role="status">
        {message}
      </div>
      {fallbackCode}
    </div>
  );
}

function MermaidPreview({ code, fallbackCode }: { code: string; fallbackCode: ReactNode }) {
  const { locale, t } = useI18n();
  const theme = useSyncExternalStore<'light' | 'dark'>(
    subscribeDocumentTheme,
    getDocumentThemeSnapshot,
    () => 'light',
  );
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; svg: string }
    | { status: 'error'; reason: 'chunk' | 'parse' }
  >({ status: 'loading' });

  useEffect(() => {
    let alive = true;
    setState({ status: 'loading' });

    const run = async () => {
      const mermaid = await ensureMermaidLoaded();
      if (!alive) return;
      if (!mermaid) {
        setState({ status: 'error', reason: 'chunk' });
        return;
      }

      const renderId = `osmat-mermaid-${++mermaidRenderSeq}`;
      const task = mermaidRenderQueue.then(async () => {
        if (!alive) return;
        try {
          mermaid.initialize(buildMermaidConfig(theme));
          const result = await mermaid.render(renderId, code);
          const svg = result?.svg?.trim() ?? '';
          if (!alive) return;
          if (!svg) {
            setState({ status: 'error', reason: 'parse' });
          } else {
            setState({ status: 'ready', svg });
          }
        } catch {
          if (alive) setState({ status: 'error', reason: 'parse' });
        } finally {
          if (typeof document !== 'undefined') {
            document.getElementById(renderId)?.remove();
            document.getElementById(`d${renderId}`)?.remove();
          }
        }
      });
      mermaidRenderQueue = task.catch(() => {});
      await task;
    };

    void run();
    return () => {
      alive = false;
    };
  }, [code, theme]);

  if (state.status === 'error') {
    return (
      <PreviewErrorFallback
        message={state.reason === 'chunk' ? t.previewChunkError : t.previewMermaidError}
        fallbackCode={fallbackCode}
      />
    );
  }

  if (state.status === 'loading') {
    return (
      <div className="md-code-preview md-code-preview-loading" role="status">
        {t.previewLoading}
      </div>
    );
  }

  return (
    <div
      className="md-code-preview md-code-preview-mermaid"
      role="region"
      aria-label={locale === 'en' ? 'Mermaid diagram preview' : 'Mermaid 图表预览'}
      // Mermaid is initialized with `securityLevel: 'strict'`.
      dangerouslySetInnerHTML={{ __html: state.svg }}
    />
  );
}

function SvgPreview({ code, fallbackCode }: { code: string; fallbackCode: ReactNode }) {
  const { locale, t } = useI18n();
  const hasDomParser = typeof DOMParser !== 'undefined';
  const sanitized = useMemo(
    () => (hasDomParser ? sanitizeSvgMarkup(code) : null),
    [code, hasDomParser],
  );

  if (!hasDomParser) {
    return (
      <div className="md-code-preview md-code-preview-loading" role="status">
        {t.previewLoading}
      </div>
    );
  }

  if (!sanitized) {
    return <PreviewErrorFallback message={t.previewSvgError} fallbackCode={fallbackCode} />;
  }

  return (
    <div
      className="md-code-preview md-code-preview-svg"
      role="region"
      aria-label={locale === 'en' ? 'SVG graphic preview' : 'SVG 图形预览'}
      // Sanitized via strict DOM tag/attribute/URL allowlist in `sanitizeSvgMarkup`.
      dangerouslySetInnerHTML={{ __html: sanitized }}
    />
  );
}

const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  "connect-src 'none'",
  "frame-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

const HTML_PREVIEW_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`;
const META_REFRESH_RE = /<meta\b[^>]*http-equiv\s*=\s*(?:['"]\s*refresh\b[^'"]*['"]|refresh\b)[^>]*>/gi;
const LEADING_DOCTYPE_RE = /^(\s*<!doctype\b[^>]*>)/i;

/**
 * Wraps raw HTML markup with a strict Content-Security-Policy meta tag positioned
 * before any user markup (immediately after a leading DOCTYPE if present) and strips
 * `<meta http-equiv="refresh">` so static previews cannot execute scripts or load
 * external network resources.
 */
export function buildSandboxedHtmlSrcDoc(rawHtml: string): string {
  const withoutRefresh = rawHtml.replace(META_REFRESH_RE, '');
  if (LEADING_DOCTYPE_RE.test(withoutRefresh)) {
    return withoutRefresh.replace(LEADING_DOCTYPE_RE, `$1${HTML_PREVIEW_CSP_META}`);
  }
  return `<!DOCTYPE html><meta charset="utf-8">${HTML_PREVIEW_CSP_META}${withoutRefresh}`;
}

function HtmlPreview({ code }: { code: string }) {
  const { locale } = useI18n();
  const srcDoc = useMemo(() => buildSandboxedHtmlSrcDoc(code), [code]);
  return (
    <div className="md-code-preview md-code-preview-html">
      <iframe
        className="md-code-preview-iframe"
        srcDoc={srcDoc}
        sandbox=""
        referrerPolicy="no-referrer"
        loading="lazy"
        title={locale === 'en' ? 'HTML preview' : 'HTML 预览'}
      />
    </div>
  );
}

export const MarkdownCodePreview = memo(function MarkdownCodePreview({
  kind,
  code,
  fallbackCode,
}: {
  kind: CodePreviewKind;
  code: string;
  fallbackCode: ReactNode;
}) {
  if (kind === 'mermaid') {
    return <MermaidPreview code={code} fallbackCode={fallbackCode} />;
  }
  if (kind === 'svg') {
    return <SvgPreview code={code} fallbackCode={fallbackCode} />;
  }
  return <HtmlPreview code={code} />;
});
