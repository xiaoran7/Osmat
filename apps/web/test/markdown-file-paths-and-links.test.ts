/**
 * Osmat — Unit tests for inline file path badges, unbracketed Windows space links,
 * safe percent decoding, and non-desktop file link status banners.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  stateIdx: number;
  idIdx: number;
}

const testState = vi.hoisted(() => ({
  harness: null as HookHarness | null,
  locale: 'zh' as 'zh' | 'en',
  desktop: false,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useId() {
      const h = testState.harness;
      if (!h) return actual.useId();
      return `:r${h.idIdx++}:`;
    },
    useState(init: unknown) {
      const h = testState.harness;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return {
    ...actual,
    createPortal(node: ReactNode) {
      return testState.harness ? node : actual.createPortal(node, globalThis.document?.body);
    },
  };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return {
    ...actual,
    useI18n() {
      if (testState.harness) {
        return {
          locale: testState.locale,
          t: actual.MESSAGES[testState.locale],
          setLocale: () => {},
        };
      }
      return actual.useI18n();
    },
  };
});

vi.mock('../src/utils/tauriHostBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/tauriHostBridge')>();
  return {
    ...actual,
    isTauriDesktopHost: () => testState.desktop,
    getDesktopOsmatRunnerStatus: vi.fn(async () => null),
    invokeTauriCommand: vi.fn(async () => null),
  };
});

import { isSafeHref } from '../src/components/MarkdownCodeAndBlocks';
import { MarkdownFileLink, isInlineFilePath, windowsFilePath } from '../src/components/MarkdownFileLink';
import { MarkdownView } from '../src/components/MarkdownView';

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) out.push(el);
  if (el.props && 'children' in el.props) {
    findElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

function textContent(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (isValidElement(node)) {
    const props = node.props as Record<string, unknown>;
    return textContent(props.children as ReactNode);
  }
  return '';
}

afterEach(() => {
  testState.harness = null;
  testState.locale = 'zh';
  testState.desktop = false;
  vi.unstubAllGlobals();
});

describe('isInlineFilePath and inline path badges', () => {
  it('accepts relative, Unix, and Windows paths with line anchors, spaces, CJK, and @scope', () => {
    const validPaths = [
      'apps/web/src/App.tsx:42',
      'apps/web/src/App.tsx:42:10',
      'apps/web/src/App.tsx#L12-L20',
      'docs/My Notes/release plan.md',
      '文档/需求说明/设计稿.md:12',
      'C:\\Users\\Tanner\\My Docs\\report.md:18:4',
      'C:/Users/Tanner/My Docs/100% done.md',
      '/Users/Tanner/My Project/index.ts#L5',
      'node_modules/@osmat/protocol/src/index.ts',
      '@osmat/web/src/App.tsx:10',
      './My Folder/file name.txt',
      '../My Folder/test.spec.ts',
      'C:\\notes.md',
    ];

    for (const sample of validPaths) {
      expect(isInlineFilePath(sample), sample).toBe(true);
      const html = renderToStaticMarkup(createElement(MarkdownView, { content: `\`${sample}\`` }));
      expect(html, sample).toContain('md-path-pill');
      expect(html, sample).toContain('<wbr/>');
    }
  });

  it('rejects URLs, shell commands, control chars, invalid Windows chars, empty segments, and edge spaces', () => {
    const invalidPaths = [
      'git diff apps/web/src/App.tsx',
      'cat apps/web/src/App.tsx',
      'node ./scripts/check.mjs',
      'https://example.com/a/b.ts',
      'http://localhost:3000/src/App.tsx',
      'file:///C:/Users/Tanner/a.ts',
      'mailto:user@example.com/a.ts',
      '//cdn.example.com/a/b.ts',
      'a/b\x00c/d.ts',
      'a/b\nc/d.ts',
      'a/b\x7fc/d.ts',
      'a/b<c>/d.ts',
      'a/b|c/d.ts',
      'a/b?c/d.ts',
      'a/b*c/d.ts',
      'a/b"c/d.ts',
      'a/b:c/d.ts',
      'a//b.ts',
      'a\\\\b.ts',
      'a/b/',
      'a/ b.ts',
      'a /b.ts',
      ' a/b.ts',
      'a/b.ts ',
      'plain.ts',
      'apps/web/README',
    ];

    for (const sample of invalidPaths) {
      expect(isInlineFilePath(sample), sample).toBe(false);
      if (!sample.includes('\n')) {
        const html = renderToStaticMarkup(createElement(MarkdownView, { content: `\`${sample}\`` }));
        expect(html, sample).not.toContain('md-path-pill');
      }
    }
  });
});

describe('windowsFilePath safe percent decoding and validation', () => {
  it('decodes valid UTF-8 percent runs while preserving literal % signs', () => {
    expect(windowsFilePath('C:/Users/Tanner/My%20Docs/notes.md')).toBe('C:\\Users\\Tanner\\My Docs\\notes.md');
    expect(windowsFilePath('C:/Users/Tanner/100% done.md')).toBe('C:\\Users\\Tanner\\100% done.md');
    expect(windowsFilePath('C:/Users/Tanner/My%20Docs/100% done.md:12:3')).toBe(
      'C:\\Users\\Tanner\\My Docs\\100% done.md',
    );
    expect(windowsFilePath('C:/Users/Tanner/%E6%96%87%E6%A1%A3/100% done.md')).toBe(
      'C:\\Users\\Tanner\\文档\\100% done.md',
    );
    expect(windowsFilePath('C:/Users/Tanner/100%AB.md')).toBe('C:\\Users\\Tanner\\100%AB.md');
    expect(windowsFilePath('/C:/Users/Tanner/My Docs/file.md#L10-L20')).toBe(
      'C:\\Users\\Tanner\\My Docs\\file.md',
    );
  });

  it('rejects control chars, invalid Windows chars, empty segments, and trailing dots or spaces', () => {
    const invalidHrefs = [
      'C:/Users/Tanner/a\x00b.md',
      'C:/Users/Tanner/a%00b.md',
      'C:/Users/Tanner/a%1Fb.md',
      'C:/Users/Tanner/a%7Fb.md',
      'C:/Users/Tanner/bad<file>.md',
      'C:/Users/Tanner/bad%3Cfile%3E.md',
      'C:/Users/Tanner/bad|file.md',
      'C:/Users/Tanner/bad?file.md',
      'C:/Users/Tanner/bad*file.md',
      'C:/Users/Tanner/bad"file.md',
      'C:/Users/Tanner/bad:file.md',
      'C:/Users//notes.md',
      'C:/Users/Tanner/',
      'C:/Users/dir./notes.md',
      'C:/Users/dir /notes.md',
      'C:/Users/dir%20/notes.md',
      'C:/Users/Tanner/notes.md ',
      'https://example.com/a.md',
    ];

    for (const href of invalidHrefs) {
      expect(windowsFilePath(href), href).toBeNull();
    }
  });
});

describe('MarkdownView unbracketed Windows space links and safe href filtering', () => {
  it('parses unbracketed Windows file links with spaces and literal percent signs', () => {
    const md = [
      '查看 [季度报告](C:\\Users\\Tanner\\My Docs\\report.md) 与 [进度](C:/Users/Tanner/My%20Docs/100% done.md:12)。',
      '带前导斜杠 [说明](/C:/Users/Tanner/My Docs/readme.md#L4)。',
      '常规链接 [文档](https://example.com/a_(b)) 与自动链接 <https://example.com/guide>。',
    ].join('\n\n');

    const html = renderToStaticMarkup(createElement(MarkdownView, { content: md }));
    expect(html).toContain('title="C:\\Users\\Tanner\\My Docs\\report.md"');
    expect(html).toContain('title="C:\\Users\\Tanner\\My Docs\\100% done.md"');
    expect(html).toContain('title="C:\\Users\\Tanner\\My Docs\\readme.md"');
    expect(html).not.toContain('[季度报告](C:');
    expect(html).not.toContain('[进度](C:');
    expect(html).toContain('href="https://example.com/a_(b)"');
    expect(html).toContain('href="https://example.com/guide"');
  });

  it('keeps isSafeHref strict against dangerous schemes and protocol-relative URLs', () => {
    const unsafe = [
      'javascript:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///C:/Users/Tanner/report.md',
      '//evil.example/payload',
      '/\\evil.example/payload',
    ];

    for (const href of unsafe) {
      expect(isSafeHref(href), href).toBe(false);
    }

    const html = renderToStaticMarkup(
      createElement(MarkdownView, {
        content: '[BadJS](javascript:alert(1)) [BadFile](file:///C:/Users/Tanner/a.txt)',
      }),
    );
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('md-device-link');
  });
});

describe('MarkdownFileLink non-desktop status explanation', () => {
  async function activateAndRender(props: { path: string; runnerId?: string; locale: 'zh' | 'en' }) {
    vi.stubGlobal('document', { body: {} });
    testState.locale = props.locale;
    testState.desktop = false;
    testState.harness = { states: [], stateIdx: 0, idIdx: 0 };

    const renderOnce = () => {
      testState.harness!.stateIdx = 0;
      testState.harness!.idIdx = 0;
      return MarkdownFileLink({
        path: props.path,
        runnerId: props.runnerId,
        copy: async () => true,
        children: 'report.md',
      });
    };

    const initialTree = renderOnce();
    const trigger = findElements(
      initialTree,
      el => el.type === 'button' && String(el.props.className ?? '').includes('md-device-link'),
    )[0];
    expect(trigger).toBeDefined();

    await (trigger!.props.onClick as () => Promise<void> | void)();
    return renderOnce();
  }

  it('renders a localized status banner in Chinese when non-desktop host has no runnerId', async () => {
    const tree = await activateAndRender({
      path: 'C:\\Users\\Tanner\\My Docs\\100% done.md',
      locale: 'zh',
    });
    const statusNodes = findElements(tree, el => el.props.role === 'status');
    expect(statusNodes).toHaveLength(1);
    expect(textContent(statusNodes[0])).toContain('桌面端');
    expect(textContent(statusNodes[0])).toContain('复制路径');
  });

  it('renders a localized status banner in English when non-desktop host has no runnerId', async () => {
    const tree = await activateAndRender({
      path: 'C:\\Users\\Tanner\\My Docs\\100% done.md',
      locale: 'en',
    });
    const statusNodes = findElements(tree, el => el.props.role === 'status');
    expect(statusNodes).toHaveLength(1);
    expect(textContent(statusNodes[0])).toContain('desktop app');
    expect(textContent(statusNodes[0])).toContain('Copy the path');
  });

  it('preserves the remote-computer explanation when runnerId is present', async () => {
    const zhTree = await activateAndRender({
      path: 'C:\\Users\\Tanner\\My Docs\\report.md',
      runnerId: 'runner-1',
      locale: 'zh',
    });
    const zhStatus = findElements(zhTree, el => el.props.role === 'status');
    expect(zhStatus).toHaveLength(1);
    expect(textContent(zhStatus[0])).toBe('文件位于会话电脑上');

    const enTree = await activateAndRender({
      path: 'C:\\Users\\Tanner\\My Docs\\report.md',
      runnerId: 'runner-1',
      locale: 'en',
    });
    const enStatus = findElements(enTree, el => el.props.role === 'status');
    expect(enStatus).toHaveLength(1);
    expect(textContent(enStatus[0])).toBe('File on the session computer');
  });
});
