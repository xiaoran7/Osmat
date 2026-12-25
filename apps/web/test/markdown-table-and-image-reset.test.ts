/**
 * Osmat — Regression tests for MarkdownSafeImage error reset on `src` changes
 * and GFM table markup preservation across native & remote Markdown views.
 * Author: Tanner
 */
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

type EffectRecord = {
  deps: unknown[] | undefined;
  create: () => void | (() => void);
  cleanup?: (() => void) | void;
};

type HookHarness = {
  stateCursor: number;
  effectCursor: number;
  states: unknown[];
  effects: EffectRecord[];
  pendingEffects: Array<{ idx: number; create: () => void | (() => void) }>;
};

const harnessRef = vi.hoisted(() => ({ current: null as HookHarness | null }));

function depsEqual(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false;
  }
  return true;
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = harnessRef.current;
      if (!h) return actual.useState(initial);
      const idx = h.stateCursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = harnessRef.current;
      if (!h) return actual.useEffect(create, deps);
      const idx = h.effectCursor++;
      const prev = h.effects[idx];
      if (!prev || deps === undefined || !depsEqual(prev.deps, deps)) {
        h.effects[idx] = { deps, create, cleanup: prev?.cleanup };
        h.pendingEffects.push({ idx, create });
      }
    },
  };
});

import { MarkdownSafeImage } from '../src/components/MarkdownExtras';
import { MarkdownView } from '../src/components/MarkdownView';
import { I18nProvider } from '../src/i18n/messages';

type AnyEl = ReactElement<Record<string, unknown>>;

function findElement(node: ReactNode, predicate: (el: AnyEl) => boolean): AnyEl | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as AnyEl;
  if (predicate(el)) return el;
  if (el.props && 'children' in el.props) {
    return findElement(el.props.children as ReactNode, predicate);
  }
  return null;
}

function createHookHarness(): HookHarness {
  return {
    stateCursor: 0,
    effectCursor: 0,
    states: [],
    effects: [],
    pendingEffects: [],
  };
}

function renderWithEffects(
  h: HookHarness,
  props: { src: string; alt: string },
): ReactNode {
  harnessRef.current = h;
  h.stateCursor = 0;
  h.effectCursor = 0;
  let tree = MarkdownSafeImage(props);

  // Flush effects triggered by render and re-render if an effect updated state.
  let guard = 0;
  while (h.pendingEffects.length > 0 && guard < 4) {
    guard += 1;
    const queue = h.pendingEffects.splice(0, h.pendingEffects.length);
    const snapshot = [...h.states];
    for (const { idx, create } of queue) {
      const prevCleanup = h.effects[idx]?.cleanup;
      if (typeof prevCleanup === 'function') prevCleanup();
      const cleanup = create();
      if (h.effects[idx]) h.effects[idx]!.cleanup = cleanup;
    }
    const changed =
      snapshot.length !== h.states.length ||
      h.states.some((val, i) => !Object.is(val, snapshot[i]));
    if (changed) {
      h.stateCursor = 0;
      h.effectCursor = 0;
      tree = MarkdownSafeImage(props);
    }
  }
  return tree;
}

describe('MarkdownSafeImage error recovery & GFM table markup', () => {
  afterEach(() => {
    harnessRef.current = null;
  });

  it('switches to .md-img-fallback on error, recovers on src change, and falls back again if new src errors', () => {
    const h = createHookHarness();

    // 1. Initial partial streaming URL renders <img>
    const initialTree = renderWithEffects(h, {
      src: 'https://example.com/partial',
      alt: '架构图',
    });
    const img1 = findElement(initialTree, (el) => el.type === 'img');
    expect(img1).not.toBeNull();
    expect(img1?.props.src).toBe('https://example.com/partial');

    // 2. Partial URL triggers onError -> switches to .md-img-fallback
    (img1?.props.onError as () => void)();
    const failedTree = renderWithEffects(h, {
      src: 'https://example.com/partial',
      alt: '架构图',
    });
    const fallback1 = findElement(
      failedTree,
      (el) => el.type === 'a' && String(el.props.className).includes('md-img-fallback'),
    );
    expect(fallback1).not.toBeNull();
    expect(fallback1?.props.href).toBe('https://example.com/partial');
    expect(findElement(failedTree, (el) => el.type === 'img')).toBeNull();

    // 3. Streaming completes with full valid URL -> useEffect resets failed to false and restores <img>
    const recoveredTree = renderWithEffects(h, {
      src: 'https://example.com/complete.png',
      alt: '架构图',
    });
    const img2 = findElement(recoveredTree, (el) => el.type === 'img');
    expect(img2).not.toBeNull();
    expect(img2?.props.src).toBe('https://example.com/complete.png');
    expect(
      findElement(
        recoveredTree,
        (el) => el.type === 'a' && String(el.props.className).includes('md-img-fallback'),
      ),
    ).toBeNull();

    // 4. If the new URL also fails -> returns to .md-img-fallback cleanly
    (img2?.props.onError as () => void)();
    const secondFailedTree = renderWithEffects(h, {
      src: 'https://example.com/complete.png',
      alt: '架构图',
    });
    const fallback2 = findElement(
      secondFailedTree,
      (el) => el.type === 'a' && String(el.props.className).includes('md-img-fallback'),
    );
    expect(fallback2).not.toBeNull();
    expect(fallback2?.props.href).toBe('https://example.com/complete.png');
  });

  it('preserves GFM table wrapper, table class, numeric td.tabular, and safe image blocking in MarkdownView', () => {
    const markdown = [
      '| 模块 | 文件 | 职责说明 | 行数 | 占比 |',
      '| :--- | :--- | :--- | ---: | ---: |',
      '| 数学公式 | `MarkdownMath.tsx` | 懒加载 KaTeX 渲染行内与块级公式 | 128 | 12.5% |',
      '| 图片安全 | `MarkdownExtras.tsx` | 校验 URL 协议并在出错时降级链接 | 665 | 87.5% |',
      '',
      '![安全图片](https://example.com/ok.png)',
      '',
      '![危险协议](javascript:alert(1))',
    ].join('\n');

    const renderView = (keyPrefix: string, locale: 'zh' | 'en') =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale },
          createElement(MarkdownView, { content: markdown, keyPrefix }),
        ),
      );

    // Native Osmat chat and remote AgentHub transcript both render via MarkdownView
    const nativeHtml = renderView('native-md', 'zh');
    const remoteHtml = renderView('remote-md', 'en');

    for (const html of [nativeHtml, remoteHtml]) {
      expect(html).toContain('class="remote-md-table-wrapper"');
      expect(html).toContain('class="remote-md-table"');
      expect(html).toContain('<td class="tabular" style="text-align:right">128</td>');
      expect(html).toContain('<td class="tabular" style="text-align:right">12.5%</td>');
      expect(html).toContain('<code class="md-inline-code">MarkdownMath.tsx</code>');
      expect(html).toContain('<img src="https://example.com/ok.png"');
      expect(html).not.toContain('javascript:alert(1)');
    }
    expect(nativeHtml).toContain('aria-label="数据表格"');
    expect(remoteHtml).toContain('aria-label="Data table"');
  });
});
