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

import { RemoteLinkContext, isSafeHref } from '../src/components/MarkdownCodeAndBlocks';
import { MarkdownFileLink, isInlineFilePath, posixFilePath, windowsFilePath } from '../src/components/MarkdownFileLink';
import { MarkdownView } from '../src/components/MarkdownView';
import { visitMarkdownHighlightSegments } from '../src/components/markdownInlineParser';
import { externalLinkUrl, localPageUrl } from '../src/utils/externalLinks';
import { getDesktopOsmatRunnerStatus, invokeTauriCommand } from '../src/utils/tauriHostBridge';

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
  vi.mocked(getDesktopOsmatRunnerStatus).mockReset().mockResolvedValue(null);
  vi.mocked(invokeTauriCommand).mockReset().mockResolvedValue(null);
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
      '/D:/repo/src/app.ts',
      '\\D:\\repo\\a.ts',
      '/D:/repo/src/app.ts:42:10',
      '\\D:\\repo\\a.ts#L8',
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
      '//server/share/a.ts',
      '\\\\server\\share\\a.ts',
      '//D:/repo/a.ts',
      '\\\\D:\\repo\\a.ts',
      '/D:/repo/a.ts:stream',
      'D:\\repo\\a.ts:stream',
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
    expect(windowsFilePath('/D:/repo/src/app.ts')).toBe('D:\\repo\\src\\app.ts');
    expect(windowsFilePath('\\D:\\repo\\a.ts')).toBe('D:\\repo\\a.ts');
    expect(windowsFilePath('\\D:\\repo\\a.ts:12:3')).toBe('D:\\repo\\a.ts');
  });

  it('rejects control chars, invalid Windows chars, empty segments, and trailing dots or spaces', () => {
    const invalidHrefs = [
      '//server/share/a.ts',
      '\\\\server\\share\\a.ts',
      '//D:/repo/a.ts',
      '\\\\D:\\repo\\a.ts',
      '/D:/repo/a.ts:stream',
      'D:\\repo\\a.ts:stream',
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
  it('handles balanced brackets in file labels without swallowing adjacent links', () => {
    const content = '[报告[2026].txt](D:/资料/报告[2026].txt#L3) [第二[版[2]]](https://example.org/2) [邻居](https://example.org/3)';
    const html = renderToStaticMarkup(createElement(MarkdownView, { content }));
    expect(html).toContain('title="D:\\资料\\报告[2026].txt"');
    expect(html).not.toContain('[报告[2026].txt](');
    expect(html).toContain('href="https://example.org/2"');
    expect(html).toContain('href="https://example.org/3"');
    expect(html).toContain('第二[版[2]]');
  });

  it('preserves escapes and URL checks for bracketed labels', () => {
    const content = '[a\\]b](https://example.org/ok) [安全[检查]](javascript:alert(1)) ![icon[1]](https://example.org/i.png)';
    const html = renderToStaticMarkup(createElement(MarkdownView, { content }));
    expect(html).toContain('href="https://example.org/ok"');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('href="https://example.org/i.png"');
  });

  it('parses unbracketed Windows file links with spaces and literal percent signs', () => {
    const md = [
      '查看 [季度报告](C:\\Users\\Tanner\\My Docs\\report.md) 与 [进度](C:/Users/Tanner/My%20Docs/100% done.md:12)。',
      '带前导斜杠 [说明](/C:/Users/Tanner/My Docs/readme.md#L4) 与 [反斜杠](\\D:\\repo\\a.ts) 与 [含空格](\\D:\\My Docs\\a.ts)。',
      '非法冒号 [ADS](/D:/repo/a.ts:stream) 与 [UNC](//server/share/a.ts)。',
      '常规链接 [文档](https://example.com/a_(b)) 与自动链接 <https://example.com/guide>。',
    ].join('\n\n');

    const html = renderToStaticMarkup(createElement(MarkdownView, { content: md }));
    expect(html).toContain('title="C:\\Users\\Tanner\\My Docs\\report.md"');
    expect(html).toContain('title="C:\\Users\\Tanner\\My Docs\\100% done.md"');
    expect(html).toContain('title="C:\\Users\\Tanner\\My Docs\\readme.md"');
    expect(html).toContain('title="D:\\repo\\a.ts"');
    expect(html).toContain('title="D:\\My Docs\\a.ts"');
    expect(html).not.toContain('href="/D:/repo/a.ts:stream"');
    expect(html).not.toContain('href="//server/share/a.ts"');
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

  it('invokes desktop Tauri file action on desktop host and falls back to modal on remote mismatch for POSIX paths', async () => {
    vi.stubGlobal('document', { body: {} });
    testState.locale = 'zh';
    testState.desktop = true;
    testState.harness = { states: [], stateIdx: 0, idIdx: 0 };
    vi.mocked(getDesktopOsmatRunnerStatus).mockResolvedValue({ deviceId: 'pc-1' } as never);

    const renderLink = (runnerId?: string) => {
      testState.harness!.stateIdx = 0;
      testState.harness!.idIdx = 0;
      return MarkdownFileLink({
        path: '/Users/Tanner/My Project/main.ts',
        runnerId,
        copy: async () => true,
        children: 'main.ts',
      });
    };

    const desktopTree = renderLink('pc-1');
    const moreButtons = findElements(
      desktopTree,
      el => el.type === 'button' && String(el.props.className ?? '').includes('md-file-more'),
    );
    expect(moreButtons).toHaveLength(1);
    const trigger = findElements(
      desktopTree,
      el => el.type === 'button' && String(el.props.className ?? '').includes('md-device-link'),
    )[0]!;
    await (trigger.props.onClick as () => Promise<void>)();
    expect(invokeTauriCommand).toHaveBeenCalledWith('osmat_file_link', {
      path: '/Users/Tanner/My Project/main.ts',
      menu: false,
      en: false,
    });

    testState.harness = { states: [], stateIdx: 0, idIdx: 0 };
    const remoteTree = renderLink('other-pc');
    const remoteTrigger = findElements(
      remoteTree,
      el => el.type === 'button' && String(el.props.className ?? '').includes('md-device-link'),
    )[0]!;
    await (remoteTrigger.props.onClick as () => Promise<void>)();
    const afterRemote = renderLink('other-pc');
    const statusNodes = findElements(afterRemote, el => el.props.role === 'status');
    expect(statusNodes).toHaveLength(1);
    expect(textContent(statusNodes[0])).toBe('文件位于会话电脑上');
  });
});

describe('CJK bare URL boundaries, loopback interception, and angle-bracket href trimming', () => {
  it('stops bare URLs before CJK/fullwidth punctuation while preserving UTF-8 URL path segments', () => {
    const md = [
      '访问 http://127.0.0.1:8080，打开它。',
      '本地端口（http://localhost:3000）已就绪。',
      '查看 https://example.com，然后继续；参考 https://example.com/a_(b)。',
      '词条 https://zh.wikipedia.org/wiki/中文页面，以及 https://example.com/path…说明与 https://example.com—“引用”。',
    ].join('\n\n');

    const html = renderToStaticMarkup(createElement(MarkdownView, { content: md }));
    expect(html).toContain('href="http://127.0.0.1:8080/"');
    expect(html).toContain('</a>，打开它。');
    expect(html).toContain('（<a href="http://localhost:3000/"');
    expect(html).toContain('</a>）已就绪。');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('</a>，然后继续');
    expect(html).toContain('href="https://example.com/a_(b)"');
    expect(html).toContain('href="https://zh.wikipedia.org/wiki/中文页面"');
    expect(html).toContain('href="https://example.com/path"');
    expect(html).toContain('</a>…说明');
    expect(html).toContain('</a>—“引用”');

    const segments: string[] = [];
    visitMarkdownHighlightSegments('访问 http://127.0.0.1:8080，打开它', (seg) => segments.push(seg));
    expect(segments).toEqual(['访问 ', 'http://127.0.0.1:8080', '，打开它']);
  });

  it('preserves fullwidth digits/letters, halfwidth katakana, and Japanese iteration marks in bare URL paths', () => {
    const md = [
      '章节 https://example.com/第１章，继续。',
      '全角字母（https://example.com/ＡＢＣ/ｘｙｚ）与半角片假名 https://example.com/ｶﾀｶﾅ。',
      '日文迭代符 https://example.com/人々/日々！',
    ].join('\n\n');

    const html = renderToStaticMarkup(createElement(MarkdownView, { content: md }));
    expect(html).toContain('href="https://example.com/第１章"');
    expect(html).toContain('</a>，继续。');
    expect(html).toContain('href="https://example.com/ＡＢＣ/ｘｙｚ"');
    expect(html).toContain('</a>）与半角片假名');
    expect(html).toContain('href="https://example.com/ｶﾀｶﾅ"');
    expect(html).toContain('href="https://example.com/人々/日々"');
    expect(html).toContain('</a>！');

    const segments: string[] = [];
    visitMarkdownHighlightSegments('章节 https://example.com/第１章，继续', (seg) => segments.push(seg));
    expect(segments).toEqual(['章节 ', 'https://example.com/第１章', '，继续']);
  });

  it('preserves localPageUrl remote-page interception for loopback URLs adjacent to CJK punctuation and trimmed angle brackets', () => {
    const html = renderToStaticMarkup(
      createElement(
        RemoteLinkContext.Provider,
        { value: { runnerId: 'pc-1', showPage: () => {} } },
        createElement(MarkdownView, {
          content: '打开 http://127.0.0.1:8080，或者（http://localhost:3000），也可点 [预览](< http://127.0.0.1:5173/app >)。',
        }),
      ),
    );
    expect(html).not.toContain('<a ');
    expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(3);
    expect(html).toContain('http://127.0.0.1:8080');
    expect(html).toContain('http://localhost:3000');
    expect(html).toContain('预览');
  });

  it('trims unwrapped angle-bracket hrefs and trims direct externalLinkUrl/localPageUrl while rejecting control chars', () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownView, {
        content: '[文档](< https://example.com/guide >) 与 [空白](<   >)',
      }),
    );
    expect(html).toContain('href="https://example.com/guide"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('<span>空白</span>');

    expect(externalLinkUrl(' https://example.com/a ')).toBe('https://example.com/a');
    expect(localPageUrl(' http://127.0.0.1:8080/app ')).toBe('http://127.0.0.1:8080/app');
    expect(externalLinkUrl('https://example.com/\tbad')).toBeNull();
    expect(externalLinkUrl('\thttps://example.com')).toBeNull();
    expect(localPageUrl('http://127.0.0.1:8080\n')).toBeNull();
  });
});

describe('POSIX file links, Windows parentheses paths, and expanded line-range suffixes', () => {
  it('supports colon and column line-range suffixes across inline paths, Windows paths, and POSIX paths', () => {
    const rangeSamples = [
      'apps/web/src/App.tsx:10-25',
      'apps/web/src/App.tsx:10:5-25',
      'apps/web/src/App.tsx:10:5-12:8',
      'apps/web/src/App.tsx#L10C5-L20C8',
      'C:\\Program Files (x86)\\App\\main.ts:10:5-12:8',
      '/Users/Tanner/My Project/App (v2)/main.ts#L10C5-L20C8',
    ];
    for (const sample of rangeSamples) {
      expect(isInlineFilePath(sample), sample).toBe(true);
    }

    expect(windowsFilePath('C:\\Program Files (x86)\\App\\main.ts:10-25')).toBe(
      'C:\\Program Files (x86)\\App\\main.ts',
    );
    expect(windowsFilePath('C:/Program Files (x86)/App/main.ts:10:5-12:8')).toBe(
      'C:\\Program Files (x86)\\App\\main.ts',
    );
    expect(windowsFilePath('C:/Program Files (x86)/App/main.ts#L10C5-L20C8')).toBe(
      'C:\\Program Files (x86)\\App\\main.ts',
    );

    expect(posixFilePath('/Users/Tanner/My Project/src/App.tsx:10-25')).toBe(
      '/Users/Tanner/My Project/src/App.tsx',
    );
    expect(posixFilePath('/home/user/App (v2)/main.ts:10:5-25')).toBe(
      '/home/user/App (v2)/main.ts',
    );
    expect(posixFilePath('/home/user/My%20Docs/%E6%96%87%E6%A1%A3/100% done.md#L10C5-L20C8')).toBe(
      '/home/user/My Docs/文档/100% done.md',
    );
    expect(posixFilePath('/home/user/100%AB.md')).toBe('/home/user/100%AB.md');

    const nonPosixFiles = [
      '/settings',
      '/chat/123',
      '/api/v1/status',
      '/docs/.env',
      '/docs/..md',
      '/download/file.zip?token=1',
      '//evil.example/a.ts',
      '/\\evil.example/a.ts',
      '/C:/Users/Tanner/a.md',
      '/Users//a.ts',
      '/Users/Tanner/',
      '/Users/Tanner/a%00b.ts',
      '/Users/Tanner/a\nb.ts',
      '/Users/dir%20/a.ts',
    ];
    for (const sample of nonPosixFiles) {
      expect(posixFilePath(sample), sample).toBeNull();
    }
  });

  it('routes POSIX file links and Windows parentheses paths to MarkdownFileLink while keeping web routes as anchors', () => {
    const md = [
      'Windows: [main.ts](C:\\Program Files (x86)\\App\\main.ts:12) (note)',
      'POSIX: [App.tsx](/Users/Tanner/My Project/App (v2)/App.tsx:10-25) (note)',
      'Routes: [设置](/settings) 与 [会话](/chat/123)',
    ].join('\n\n');

    const html = renderToStaticMarkup(createElement(MarkdownView, { content: md }));
    expect(html).toContain('title="C:\\Program Files (x86)\\App\\main.ts"');
    expect(html).toContain('title="/Users/Tanner/My Project/App (v2)/App.tsx"');
    expect(html).toContain('</span> (note)');
    expect(html).toContain('href="/settings" target="_blank" rel="noopener noreferrer"');
    expect(html).toContain('href="/chat/123" target="_blank" rel="noopener noreferrer"');
  });

  it('blocks embedded tabs and control characters in isSafeHref', () => {
    const unsafe = [
      'https://example.com/\tfoo',
      '\tjavascript:alert(1)',
      'java\tscript:alert(1)',
      '/Users/a\x00b/c.ts',
      'https://example.com/\x1f',
    ];
    for (const href of unsafe) {
      expect(isSafeHref(href), href).toBe(false);
    }
  });
});
