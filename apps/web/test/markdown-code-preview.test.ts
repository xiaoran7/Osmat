/**
 * Osmat — Behavioral tests for lazy Mermaid, sanitized SVG, and sandboxed HTML previews
 * (`markdown-code-preview.test.ts`).
 * Author: Tanner
 */
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildMermaidConfig,
  ensureMermaidLoaded,
  getCodePreviewKind,
  MarkdownCodePreview,
  sanitizeSvgMarkup,
  setMermaidLoaderForTest,
} from '../src/components/MarkdownCodePreview';
import { MarkdownView } from '../src/components/MarkdownView';
import { I18nProvider, type OsmatLocale } from '../src/i18n/messages';

const CJK_RE = /[\u4e00-\u9fff]/;

function renderInLocale(locale: OsmatLocale, element: ReactElement): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, { locale, setLocale: () => {}, children: element }),
  );
}

/**
 * Minimal DOM tree implementation for exercising `sanitizeSvgMarkup` in Node Vitest
 * without pulling in an external DOM library.
 */
class MiniAttr {
  constructor(
    public name: string,
    public value: string,
  ) {}
}

class MiniNode {
  childNodes: MiniNode[] = [];
  constructor(
    public nodeType: number,
    public textContent = '',
  ) {}
}

class MiniElement extends MiniNode {
  localName: string;
  tagName: string;
  attributes: MiniAttr[] = [];

  constructor(tag: string, attrs: Array<[string, string]> = [], children: MiniNode[] = []) {
    super(1);
    this.localName = tag;
    this.tagName = tag;
    this.attributes = attrs.map(([k, v]) => new MiniAttr(k, v));
    this.childNodes = children;
  }

  removeAttribute(name: string): void {
    this.attributes = this.attributes.filter((a) => a.name !== name);
  }

  removeChild(child: MiniNode): void {
    this.childNodes = this.childNodes.filter((c) => c !== child);
  }

  get outerHTML(): string {
    const attrsStr = this.attributes
      .map((a) => ` ${a.name}="${a.value.replace(/"/g, '&quot;')}"`)
      .join('');
    const inner = this.childNodes
      .map((c) => (c instanceof MiniElement ? c.outerHTML : c.nodeType === 3 ? c.textContent : ''))
      .join('');
    return `<${this.tagName}${attrsStr}>${inner}</${this.tagName}>`;
  }
}

function makeParserCtor(root: MiniElement | null, hasParserError = false): typeof DOMParser {
  return class FakeDOMParser {
    parseFromString(): Document {
      return {
        documentElement: root,
        getElementsByTagName: (name: string) => (name === 'parsererror' && hasParserError ? [{}] : []),
      } as unknown as Document;
    }
  } as unknown as typeof DOMParser;
}

describe('getCodePreviewKind', () => {
  it('maps mermaid, svg, html, and htm to preview kinds and ignores other languages', () => {
    expect(getCodePreviewKind('mermaid')).toBe('mermaid');
    expect(getCodePreviewKind('svg')).toBe('svg');
    expect(getCodePreviewKind('html')).toBe('html');
    expect(getCodePreviewKind('htm')).toBe('html');
    expect(getCodePreviewKind('ts')).toBeNull();
    expect(getCodePreviewKind('json')).toBeNull();
    expect(getCodePreviewKind('diff')).toBeNull();
    expect(getCodePreviewKind('')).toBeNull();
  });
});

describe('FencedCodeBlock inline preview toggle & streaming guard', () => {
  it('keeps raw source code active and hides preview toggle while streaming', () => {
    const htmlMd = '```html\n<button onclick="alert(1)">Hi</button>\n';
    const streamingOut = renderInLocale(
      'en',
      createElement(MarkdownView, { content: htmlMd, isStreaming: true }),
    );
    expect(streamingOut).toContain('<code>');
    expect(streamingOut).not.toContain('<iframe');
    expect(streamingOut).not.toContain('md-code-preview');
    expect(streamingOut).not.toContain('>Preview<');
    expect(streamingOut).not.toContain('>Code<');
  });

  it('shows localized Preview/Code toggle once settled and preserves Copy/Wrap controls', () => {
    const settledHtml = '```html\n<div>Hello Osmat</div>\n```';
    const enOut = renderInLocale(
      'en',
      createElement(MarkdownView, { content: settledHtml, isStreaming: false }),
    );
    expect(CJK_RE.test(enOut)).toBe(false);
    expect(enOut).toContain('>Code<');
    expect(enOut).toContain('>Wrap<');
    expect(enOut).toContain('>Copy<');
    expect(enOut).toContain('<iframe');
    expect(enOut).toContain('sandbox="allow-scripts"');
    expect(enOut).not.toContain('allow-same-origin');
    expect(enOut).not.toContain('allow-top-navigation');
    expect(enOut).not.toContain('allow-popups');
    expect(enOut).toContain('srcDoc="&lt;div&gt;Hello Osmat&lt;/div&gt;"');

    const zhOut = renderInLocale(
      'zh',
      createElement(MarkdownView, { content: settledHtml, isStreaming: false }),
    );
    expect(zhOut).toContain('>代码<');
    expect(zhOut).toContain('>复制<');
    expect(zhOut).toContain('sandbox="allow-scripts"');
  });

  it('renders htm, mermaid, and svg settled fences with preview toggle and leaves non-previewable blocks unchanged', () => {
    const htmOut = renderInLocale(
      'en',
      createElement(MarkdownView, { content: '```htm\n<p>Prototype</p>\n```', isStreaming: false }),
    );
    expect(htmOut).toContain('sandbox="allow-scripts"');
    expect(htmOut).toContain('>Code<');

    const mermaidOut = renderInLocale(
      'en',
      createElement(MarkdownView, { content: '```mermaid\ngraph TD\n  A --> B\n```', isStreaming: false }),
    );
    expect(mermaidOut).toContain('>Code<');
    expect(mermaidOut).toContain('md-code-preview-loading');

    const tsOut = renderInLocale(
      'en',
      createElement(MarkdownView, { content: '```ts\nconst x = 1;\n```', isStreaming: false }),
    );
    expect(tsOut).toContain('<code>');
    expect(tsOut).not.toContain('>Code<');
    expect(tsOut).not.toContain('>Preview<');
    expect(tsOut).not.toContain('md-code-preview');
  });
});

describe('sanitizeSvgMarkup strict DOM allowlist', () => {
  it('strips script, foreignObject, iframe, style, on* handlers, and unsafe href/url attributes', () => {
    const svgRoot = new MiniElement(
      'svg',
      [
        ['viewBox', '0 0 100 100'],
        ['onload', 'alert(1)'],
        ['style', 'background:url(https://evil.example/leak)'],
      ],
      [
        new MiniElement('script', [], [new MiniNode(3, 'window.__xss = true;')]),
        new MiniElement('foreignObject', [], [new MiniElement('iframe', [['src', 'https://evil.example']])]),
        new MiniElement('iframe', [['src', 'javascript:alert(1)']]),
        new MiniElement('style', [], [new MiniNode(3, 'body { display: none; }')]),
        new MiniElement('defs', [], [
          new MiniElement('linearGradient', [['id', 'g1']], [
            new MiniElement('stop', [['offset', '0%'], ['stop-color', '#b8591e']]),
          ]),
        ]),
        new MiniElement('rect', [
          ['width', '80'],
          ['height', '40'],
          ['fill', 'url(#g1)'],
          ['onclick', 'alert(2)'],
        ]),
        new MiniElement('use', [['href', '#g1']]),
        new MiniElement('use', [['xlink:href', 'javascript:alert(3)']]),
        new MiniElement('path', [['d', 'M0 0 L10 10'], ['stroke', 'url(https://evil.example/s#x)']]),
      ],
    );

    const out = sanitizeSvgMarkup('<svg/>', makeParserCtor(svgRoot));
    expect(out).not.toBeNull();
    expect(out).not.toContain('<script');
    expect(out).not.toContain('foreignObject');
    expect(out).not.toContain('<iframe');
    expect(out).not.toContain('<style');
    expect(out).not.toContain('onload');
    expect(out).not.toContain('onclick');
    expect(out).not.toContain('javascript:');
    expect(out).not.toContain('evil.example');
    expect(out).toContain('fill="url(#g1)"');
    expect(out).toContain('href="#g1"');
    expect(out).toContain('d="M0 0 L10 10"');
  });

  it('returns null when parsererror occurs, root is not svg, or sanitization empties the tree', () => {
    expect(sanitizeSvgMarkup('<svg><bad', makeParserCtor(null, true))).toBeNull();
    expect(sanitizeSvgMarkup('<div/>', makeParserCtor(new MiniElement('div')))).toBeNull();
    expect(sanitizeSvgMarkup('<svg/>', makeParserCtor(new MiniElement('svg')))).toBeNull();

    const onlyMalicious = new MiniElement('svg', [['viewBox', '0 0 10 10']], [
      new MiniElement('script', [], [new MiniNode(3, 'alert(1)')]),
      new MiniElement('foreignObject', [], [new MiniNode(3, 'bad')]),
    ]);
    expect(sanitizeSvgMarkup('<svg><script/></svg>', makeParserCtor(onlyMalicious))).toBeNull();
  });

  it('falls back to raw code with localized notice when DOMParser yields empty SVG', () => {
    const prevDomParser = globalThis.DOMParser;
    globalThis.DOMParser = makeParserCtor(
      new MiniElement('svg', [], [new MiniElement('script', [], [new MiniNode(3, 'alert(1)')])]),
    );
    try {
      const out = renderInLocale(
        'en',
        createElement(MarkdownCodePreview, {
          kind: 'svg',
          code: '<svg><script>alert(1)</script></svg>',
          fallbackCode: createElement('pre', null, createElement('code', null, 'RAW_SVG_FALLBACK')),
        }),
      );
      expect(out).toContain('md-code-preview-error');
      expect(out).toContain('SVG is empty or unsafe to preview; showing source.');
      expect(out).toContain('RAW_SVG_FALLBACK');
      expect(CJK_RE.test(out)).toBe(false);
    } finally {
      globalThis.DOMParser = prevDomParser;
    }
  });
});

describe('Mermaid config and lazy singleton loader', () => {
  afterEach(() => {
    setMermaidLoaderForTest(null);
  });

  it('enforces securityLevel strict and adapts high-contrast themeVariables for light and dark themes', () => {
    const light = buildMermaidConfig('light');
    const dark = buildMermaidConfig('dark');
    expect(light.securityLevel).toBe('strict');
    expect(light.startOnLoad).toBe(false);
    expect(dark.securityLevel).toBe('strict');
    expect(dark.startOnLoad).toBe(false);
    expect((light.themeVariables as Record<string, unknown>).darkMode).toBe(false);
    expect((dark.themeVariables as Record<string, unknown>).darkMode).toBe(true);
    expect((light.themeVariables as Record<string, unknown>).background).not.toBe(
      (dark.themeVariables as Record<string, unknown>).background,
    );
  });

  it('caches loaded mermaid module and resets promise on load failure so retry succeeds', async () => {
    const fakeMermaid = { initialize: vi.fn(), render: vi.fn(async () => ({ svg: '<svg/>' })) };
    let attempts = 0;
    setMermaidLoaderForTest(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('chunk failed');
      return fakeMermaid;
    });

    const first = await ensureMermaidLoaded();
    expect(first).toBeNull();
    const second = await ensureMermaidLoaded();
    expect(second).toBe(fakeMermaid);
    const third = await ensureMermaidLoaded();
    expect(third).toBe(fakeMermaid);
    expect(attempts).toBe(2);
  });
});
