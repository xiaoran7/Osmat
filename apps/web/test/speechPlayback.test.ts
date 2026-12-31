/**
 * Unit & component tests for client-side Web Speech read-aloud (`speechPlayback.test.ts`).
 * Covers feature detection, Markdown normalization, singleton toggle/replacement,
 * monotonic stale-event guards, unload cancellation, and MessageActionRow default/compact rendering.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  stateIdx: number;
  refIdx: number;
  memoIdx: number;
  effectIdx: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      return [h.states[idx], (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      }];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useMemo(fn: () => unknown, deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useMemo(fn, deps);
      const idx = h.memoIdx++;
      const value = fn();
      h.memos[idx] = { value, deps };
      return value;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      h.effects[idx] = { fn, deps };
    },
    useContext(ctx: { _currentValue?: unknown }) {
      return harnessBox.current ? ctx._currentValue : actual.useContext(ctx as never);
    },
    useSyncExternalStore(sub: () => () => void, getSnap: () => unknown, getServer?: () => unknown) {
      return harnessBox.current ? getSnap() : actual.useSyncExternalStore(sub, getSnap, getServer);
    },
  };
});

import { MessageActionRow, MessageMoreMenu } from '../src/components/TimelineMessageActions';
import { I18nProvider } from '../src/i18n/messages';
import {
  getActiveSpeechEntryId,
  isSpeechPlaybackSupported,
  normalizeReadableText,
  stopMessageSpeech,
  subscribeSpeechPlayback,
  toggleMessageSpeech,
} from '../src/utils/speechPlayback';

class FakeUtterance {
  text: string;
  lang = '';
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(text = '') {
    this.text = text;
  }
}

function installSpeechHost(options?: { cancelFiresOnError?: boolean; languages?: string[] }) {
  const utterances: FakeUtterance[] = [];
  let current: FakeUtterance | null = null;
  const cancel = vi.fn(() => {
    const prev = current;
    current = null;
    if (options?.cancelFiresOnError && prev?.onerror) {
      prev.onerror();
    }
  });
  const speak = vi.fn((utterance: FakeUtterance) => {
    utterances.push(utterance);
    current = utterance;
  });
  const host = Object.assign(new EventTarget(), {
    speechSynthesis: { speak, cancel },
    SpeechSynthesisUtterance: FakeUtterance,
  });
  vi.stubGlobal('window', host);
  vi.stubGlobal('navigator', { languages: options?.languages ?? ['zh-CN', 'en-US'] });
  return { host, speak, cancel, utterances };
}

function createHarness(): HookHarness {
  return { states: [], refs: [], memos: [], effects: [], stateIdx: 0, refIdx: 0, memoIdx: 0, effectIdx: 0 };
}

function renderWithHarness<P>(component: unknown, props: P, h: HookHarness): ReactNode {
  const fn = (component as { type?: (p: P) => ReactNode }).type ?? (component as (p: P) => ReactNode);
  h.stateIdx = 0;
  h.refIdx = 0;
  h.memoIdx = 0;
  h.effectIdx = 0;
  harnessBox.current = h;
  try {
    return fn(props);
  } finally {
    harnessBox.current = null;
  }
}

function flushEffects(h: HookHarness): void {
  for (const eff of h.effects) {
    const cleanup = eff.fn();
    if (typeof cleanup === 'function') eff.cleanup = cleanup;
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    eff.cleanup?.();
  }
}

function findElements(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
  const results: ReactElement<Record<string, unknown>>[] = [];
  const visit = (current: ReactNode) => {
    if (!current || typeof current === 'boolean' || typeof current === 'string' || typeof current === 'number') return;
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    if (isValidElement(current)) {
      const el = current as ReactElement<Record<string, unknown>>;
      if (predicate(el)) results.push(el);
      if (el.props.children !== undefined) visit(el.props.children as ReactNode);
    }
  };
  visit(node);
  return results;
}

afterEach(() => {
  stopMessageSpeech();
  harnessBox.current = null;
  vi.unstubAllGlobals();
});

describe('speechPlayback utility', () => {
  it('detects Web Speech synthesis support honestly without mock fallback', () => {
    vi.stubGlobal('window', undefined);
    expect(isSpeechPlaybackSupported()).toBe(false);

    vi.stubGlobal('window', { speechSynthesis: { speak: vi.fn(), cancel: vi.fn() } });
    expect(isSpeechPlaybackSupported()).toBe(false);

    vi.stubGlobal('window', { SpeechSynthesisUtterance: FakeUtterance });
    expect(isSpeechPlaybackSupported()).toBe(false);

    installSpeechHost();
    expect(isSpeechPlaybackSupported()).toBe(true);
  });

  it('strips Markdown headings, links, emphasis, and fenced code blocks while preserving readable text', () => {
    const markdown = [
      '## Release **Summary**',
      '',
      '> Read [Osmat Docs](https://osmat.dev/docs) and inspect `snake_case_id` with _clarity_ and ~~old~~ notes.',
      '',
      '![Status badge](https://osmat.dev/badge.svg)',
      '',
      '```ts',
      'export const hiddenCode = 42;',
      '```',
      '',
      '~~~bash',
      'echo "also hidden"',
      '~~~',
      '',
      '- Final **step** ready.',
    ].join('\n');

    expect(normalizeReadableText(markdown)).toBe([
      'Release Summary',
      'Read Osmat Docs and inspect snake_case_id with clarity and old notes.',
      'Status badge',
      'Final step ready.',
    ].join('\n'));

    expect(normalizeReadableText('```ts\nconst onlyCode = true;\n```')).toBe('');
    expect(normalizeReadableText('   \n\t  ')).toBe('');
  });

  it.each(['~~~~', '````'])('matches %s fences by character and minimum length', (fence) => {
    const other = fence[0] === '~' ? '````' : '~~~~';
    const block = [fence + 'md', fence.slice(1), other, fence + 'text', 'hidden', fence].join('\n');
    expect(normalizeReadableText(block)).toBe('');
    expect(normalizeReadableText(['Summary', block, 'Conclusion'].join('\r\n'))).toBe('Summary\nConclusion');
    expect(normalizeReadableText([fence, 'hidden', fence + fence, 'After'].join('\n'))).toBe('After');
    expect(normalizeReadableText(['Intro', fence, 'hidden'].join('\n'))).toBe('Intro');
  });

  it.each(['\n', '\r\n'])('keeps prose after leading inline code with %j line endings', (newline) => {
    for (const length of [3, 4, 5, 6]) {
      const ticks = '`'.repeat(length);
      for (const indent of ['', ' ', '  ', '   ']) {
        const line = `${indent}${ticks}foo${ticks} prose`;
        expect(normalizeReadableText(['Intro', line].join(newline))).toBe('Intro\nprose');
        expect(normalizeReadableText([line, 'After'].join(newline))).toBe('prose\nAfter');
      }
    }
    expect(normalizeReadableText('```foo`bar\nAfter')).toContain('After');
    expect(normalizeReadableText('~~~lang`name\nhidden\n~~~\nAfter')).toBe('After');
  });

  it.each(['\n', '\r\n'])('skips multiline code spans within one paragraph with %j line endings', newline => {
    for (const ticks of ['```', '````']) {
      const lines = [`Intro ${ticks}foo`, `  bar${ticks} prose`];
      expect(normalizeReadableText(lines.join(newline))).toBe('Intro prose');
      for (const boundary of ['', '  ', '# Chapter', '- Item', '> Quote', '~~~\nhidden\n~~~']) {
        const readable = normalizeReadableText([lines[0], boundary, lines[1]].join(newline));
        expect(readable).toContain('foo');
        expect(readable).toContain('bar');
      }
    }
  });

  it.each(['\r', '\n', '\r\n'])('keeps code spans within the same quoted paragraph with %j line endings', newline => {
    for (const prefix of ['> ', '>> ', '> > ', '  >\t']) {
      const start = `${prefix}Intro \`\`\`foo`;
      const end = `${prefix}bar\`\`\` prose`;
      expect(normalizeReadableText([start, end].join(newline))).toBe('Intro prose');
      expect(normalizeReadableText([start, 'bar``` prose'].join(newline))).toBe('Intro prose');
      expect(normalizeReadableText([start, 'middle', end].join(newline))).toBe('Intro prose');
      expect(normalizeReadableText([prefix + '```', prefix + 'hidden', 'Outside'].join(newline))).toBe('Outside');
      for (const boundary of ['', prefix, '# Heading', '- Item', '1. Item', '---', `${prefix}# Heading`, `${prefix}- Item`, `${prefix}> Nested`]) {
        const readable = normalizeReadableText([start, boundary, end].join(newline));
        expect(readable).toContain('foo');
        expect(readable).toContain('bar');
      }
    }
  });

  it.each(['\n', '\r\n'])('only starts an interrupting ordered list at one with %j line endings', newline => {
    for (const continuation of ['2. bar', '0) bar', '0012. bar', '    1. bar', '1.   ', '+   ']) {
      const body = ['Intro ```foo', continuation, 'end``` prose'].join(newline);
      expect(normalizeReadableText(body)).toBe('Intro prose');
    }
    for (const start of ['1. bar', '1) bar', '   01. bar']) {
      const body = ['Intro ```foo', start, 'end``` prose'].join(newline);
      expect(normalizeReadableText(body)).toContain('bar');
    }
  });

  it.each(['\u3000', '\u00a0'])('does not treat %j as Markdown fence padding', (space) => {
    for (const fence of ['```', '~~~~']) {
      expect(normalizeReadableText(`Intro\n${space}${fence}literal\nConclusion`)).toContain('Conclusion');
      const block = ['Intro', fence, `${fence}${space}`, 'hidden', ` \t${fence}\t`, 'Conclusion'];
      expect(normalizeReadableText(block.join('\n'))).toBe('Intro\nConclusion');
    }
  });

  it('toggles playback, resolves BCP-47 language from locale, and replaces an active utterance', () => {
    const { speak, cancel, utterances } = installSpeechHost({ languages: ['fr-FR', 'en-GB', 'zh-Hant-TW'] });
    const listener = vi.fn();
    const unsubscribe = subscribeSpeechPlayback(listener);

    expect(toggleMessageSpeech('msg-1', '## Hello **world**', 'en')).toBe(true);
    expect(getActiveSpeechEntryId()).toBe('msg-1');
    expect(speak).toHaveBeenCalledTimes(1);
    expect(utterances[0]?.text).toBe('Hello world');
    expect(utterances[0]?.lang).toBe('en-GB');
    expect(listener).toHaveBeenCalledTimes(1);

    // Replacing with a second message cancels the first immediately
    expect(toggleMessageSpeech('msg-2', '你好，[Osmat](https://osmat.dev)', 'zh')).toBe(true);
    expect(getActiveSpeechEntryId()).toBe('msg-2');
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(speak).toHaveBeenCalledTimes(2);
    expect(utterances[1]?.text).toBe('你好，Osmat');
    expect(utterances[1]?.lang).toBe('zh-Hant-TW');

    // Toggling the active entry stops playback
    expect(toggleMessageSpeech('msg-2', '你好，[Osmat](https://osmat.dev)', 'zh')).toBe(false);
    expect(getActiveSpeechEntryId()).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(3);

    unsubscribe();
  });

  it('guards against stale onend and onerror callbacks from cancelled utterances', () => {
    const { utterances } = installSpeechHost({ cancelFiresOnError: true });

    expect(toggleMessageSpeech('msg-1', 'First message', 'en')).toBe(true);
    const first = utterances[0]!;

    expect(toggleMessageSpeech('msg-2', 'Second message', 'en')).toBe(true);
    const second = utterances[1]!;

    // Both synchronous onerror (during cancel) and late async callbacks from first must not clear msg-2
    first.onend?.();
    first.onerror?.();
    expect(getActiveSpeechEntryId()).toBe('msg-2');

    // Active utterance completion clears state cleanly
    second.onend?.();
    expect(getActiveSpeechEntryId()).toBeNull();
  });

  it.each(['pagehide', 'beforeunload'] as const)('cancels active speech on %s navigation event', (eventName) => {
    const { host, cancel } = installSpeechHost();
    expect(toggleMessageSpeech('msg-nav', 'Navigation audio check', 'en')).toBe(true);
    expect(getActiveSpeechEntryId()).toBe('msg-nav');

    host.dispatchEvent(new Event(eventName));
    expect(getActiveSpeechEntryId()).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(2);
  });
});

describe('MessageActionRow speech playback UI', () => {
  it('renders read-aloud toggle in default mode and hides when unsupported or code-only', () => {
    vi.stubGlobal('window', undefined);
    const unsupportedHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MessageActionRow, {
          content: 'Hello world',
          quoteLabel: 'Assistant',
          entryId: 'entry-unsupported',
          isEn: true,
        }),
      ),
    );
    expect(unsupportedHtml).not.toContain('Read aloud');

    installSpeechHost();
    const codeOnlyHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(MessageActionRow, {
          content: '```ts\nconst x = 1;\n```',
          quoteLabel: 'Assistant',
          entryId: 'entry-code',
          isEn: true,
        }),
      ),
    );
    expect(codeOnlyHtml).not.toContain('Read aloud');

    const idleHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MessageActionRow, {
          content: '测试**朗读**功能',
          quoteLabel: '助手',
          entryId: 'entry-1',
        }),
      ),
    );
    expect(idleHtml).toContain('aria-label="朗读"');
    expect(idleHtml).toContain('aria-pressed="false"');
    expect(idleHtml).toContain('msg-action-btn is-icon-only');

    toggleMessageSpeech('entry-1', '测试**朗读**功能', 'zh');
    const activeHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(MessageActionRow, {
          content: '测试**朗读**功能',
          quoteLabel: '助手',
          entryId: 'entry-1',
        }),
      ),
    );
    expect(activeHtml).toContain('aria-label="停止朗读"');
    expect(activeHtml).toContain('aria-pressed="true"');
    expect(activeHtml).toContain('msg-action-btn is-icon-only is-active');
  });

  it('renders compact mobile menu item and stops owned playback on unmount without disturbing other rows', () => {
    installSpeechHost();
    const rowHarness = createHarness();
    const tree = renderWithHarness(
      MessageActionRow,
      {
        content: 'Compact speech message',
        quoteLabel: 'Assistant',
        entryId: 'entry-compact',
        compact: true,
        isEn: true,
      },
      rowHarness,
    );
    flushEffects(rowHarness);

    const menus = findElements(tree, (el) => el.type === MessageMoreMenu);
    expect(menus).toHaveLength(1);

    const menuChildrenMarkup = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        menus[0]!.props.children as ReactNode,
      ),
    );
    expect(menuChildrenMarkup).toContain('class="msg-more-item"');
    expect(menuChildrenMarkup).toContain('aria-label="Read aloud"');
    expect(menuChildrenMarkup).toContain('Read aloud');

    // Start speech on another row: unmounting entry-compact must not stop entry-other
    toggleMessageSpeech('entry-other', 'Other message', 'en');
    unmountHarness(rowHarness);
    expect(getActiveSpeechEntryId()).toBe('entry-other');

    // Start speech on entry-compact: unmounting entry-compact stops its own playback
    const ownedHarness = createHarness();
    renderWithHarness(
      MessageActionRow,
      {
        content: 'Owned speech message',
        quoteLabel: 'Assistant',
        entryId: 'entry-compact',
        compact: true,
        isEn: true,
      },
      ownedHarness,
    );
    flushEffects(ownedHarness);
    toggleMessageSpeech('entry-compact', 'Owned speech message', 'en');
    expect(getActiveSpeechEntryId()).toBe('entry-compact');
    unmountHarness(ownedHarness);
    expect(getActiveSpeechEntryId()).toBeNull();
  });
});
