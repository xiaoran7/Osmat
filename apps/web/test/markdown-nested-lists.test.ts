/**
 * Osmat — Regression suite for Markdown nested list tree construction,
 * zero-indexed ordered list start numbers, AgentHubThinkingAccordion rendering,
 * Find-in-Chat highlight traversal, and streaming parity.
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentHubThinkingAccordion } from '../src/components/AgentHubThinkingAccordion';
import { buildListTree } from '../src/components/MarkdownExtras';
import { visitMarkdownHighlightSegments } from '../src/components/markdownInlineParser';
import {
  MarkdownView,
  splitMarkdownBlocks,
  stepStreamingMarkdownCache,
} from '../src/components/MarkdownView';
import { I18nProvider } from '../src/i18n/messages';

function renderMarkdownHtml(content: string): string {
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale: 'zh', setLocale: () => {} },
      createElement(MarkdownView, { content }),
    ),
  );
}

describe('Markdown nested lists & zero-indexed ordered starts', () => {
  it('preserves 0/3/4/3/0 ordered/unordered hierarchy without splitting the outer <ol>', () => {
    const md = [
      '1. Top one',
      '   - Mid A',
      '    - Leaf A1',
      '   - Mid B',
      '2. Top two',
    ].join('\n');

    const tree = buildListTree(md.split('\n'));
    expect(tree).toHaveLength(2);
    expect(tree[0]!.text).toBe('Top one');
    expect(tree[0]!.ordered).toBe(true);
    expect(tree[0]!.children).toHaveLength(2);
    expect(tree[0]!.children[0]!.text).toBe('Mid A');
    expect(tree[0]!.children[0]!.children).toHaveLength(1);
    expect(tree[0]!.children[0]!.children[0]!.text).toBe('Leaf A1');
    expect(tree[0]!.children[1]!.text).toBe('Mid B');
    expect(tree[1]!.text).toBe('Top two');
    expect(tree[1]!.ordered).toBe(true);

    const html = renderMarkdownHtml(md);
    expect(html.match(/<ol class="md-list">/g)).toHaveLength(1);
    expect(html.match(/<ul class="md-list md-list-nested">/g)).toHaveLength(2);
    expect(html).toContain('Top one');
    expect(html).toContain('Leaf A1');
    expect(html).toContain('Top two');
  });

  it('preserves 0/2/3/2 unordered nesting and 0/1/2 deep 1-space nesting', () => {
    const u0232 = [
      '- Root',
      '  - Child 1',
      '   - Grandchild',
      '  - Child 2',
    ].join('\n');

    const tree0232 = buildListTree(u0232.split('\n'));
    expect(tree0232).toHaveLength(1);
    expect(tree0232[0]!.children.map((n) => n.text)).toEqual(['Child 1', 'Child 2']);
    expect(tree0232[0]!.children[0]!.children.map((n) => n.text)).toEqual(['Grandchild']);

    const html0232 = renderMarkdownHtml(u0232);
    expect(html0232.match(/<ul class="md-list">/g)).toHaveLength(1);
    expect(html0232.match(/<ul class="md-list md-list-nested">/g)).toHaveLength(2);

    const u012 = [
      '- Level 0',
      ' - Level 1',
      '  - Level 2',
    ].join('\n');

    const tree012 = buildListTree(u012.split('\n'));
    expect(tree012).toHaveLength(1);
    expect(tree012[0]!.text).toBe('Level 0');
    expect(tree012[0]!.children).toHaveLength(1);
    expect(tree012[0]!.children[0]!.text).toBe('Level 1');
    expect(tree012[0]!.children[0]!.children).toHaveLength(1);
    expect(tree012[0]!.children[0]!.children[0]!.text).toBe('Level 2');
  });

  it('handles tab indentation, leading-indented roots, intermediate dedents, and continuation lines', () => {
    const tabbed = [
      '- Root',
      '\t- Tab child 1',
      '\t\t- Tab grandchild',
      '\t- Tab child 2',
    ].join('\n');
    const tabTree = buildListTree(tabbed.split('\n'));
    expect(tabTree).toHaveLength(1);
    expect(tabTree[0]!.children.map((n) => n.text)).toEqual(['Tab child 1', 'Tab child 2']);
    expect(tabTree[0]!.children[0]!.indent).toBe(4);
    expect(tabTree[0]!.children[0]!.children[0]!.indent).toBe(8);
    expect(buildListTree(['- Root', '  \t- Tab child 1', '    \t- Tab grandchild', '    - Tab child 2'])).toEqual(tabTree);
    expect(tabTree[0]!.children[0]!.children[0]!.text).toBe('Tab grandchild');

    const leadingIndented = [
      '  - Indented root 1',
      '    - Nested under 1',
      '  - Indented root 2',
    ].join('\n');
    const leadingTree = buildListTree(leadingIndented.split('\n'));
    expect(leadingTree.map((n) => n.text)).toEqual(['Indented root 1', 'Indented root 2']);
    expect(leadingTree[0]!.children.map((n) => n.text)).toEqual(['Nested under 1']);

    const intermediateDedent = [
      '- Root 0',
      '    - Deep child 4',
      '  - Mid child 2',
    ].join('\n');
    const dedentTree = buildListTree(intermediateDedent.split('\n'));
    expect(dedentTree).toHaveLength(1);
    expect(dedentTree[0]!.children.map((n) => n.text)).toEqual(['Deep child 4', 'Mid child 2']);

    const withContinuation = [
      '1. First item',
      '   continued on next line',
      '   - Sub item',
      '     sub continuation',
      '2. Second item',
    ].join('\n');
    const contTree = buildListTree(withContinuation.split('\n'));
    expect(contTree).toHaveLength(2);
    expect(contTree[0]!.text).toBe('First item\ncontinued on next line');
    expect(contTree[0]!.children[0]!.text).toBe('Sub item\nsub continuation');
    expect(contTree[1]!.text).toBe('Second item');
  });

  it('emits start="0" for 0. and 0) ordered lists while preserving start="3" and omitting start on 1.', () => {
    const zeroDot = '0. Zero step\n1. First step';
    const zeroDotTree = buildListTree(zeroDot.split('\n'));
    expect(zeroDotTree[0]!.startNum).toBe(0);
    const zeroDotHtml = renderMarkdownHtml(zeroDot);
    expect(zeroDotHtml).toContain('<ol class="md-list" start="0">');

    const zeroParen = '0) Zero paren\n1) One paren';
    const zeroParenTree = buildListTree(zeroParen.split('\n'));
    expect(zeroParenTree[0]!.startNum).toBe(0);
    const zeroParenHtml = renderMarkdownHtml(zeroParen);
    expect(zeroParenHtml).toContain('<ol class="md-list" start="0">');

    const startThree = '3. Third step\n4. Fourth step';
    const startThreeHtml = renderMarkdownHtml(startThree);
    expect(startThreeHtml).toContain('<ol class="md-list" start="3">');

    const startOne = '1. Default step\n2. Next step';
    const startOneHtml = renderMarkdownHtml(startOne);
    expect(startOneHtml).toContain('<ol class="md-list">');
    expect(startOneHtml).not.toContain('start="1"');
  });

  it('renders nested lists in AgentHubThinkingAccordion without splitting outer <ol> blocks', () => {
    const thinkingMd = [
      '0. Inspect baseline',
      '   - Check stack logic',
      '    - Verify 1-space indent',
      '   - Check zero start',
      '1. Apply minimal fix',
    ].join('\n');

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(AgentHubThinkingAccordion, {
          text: thinkingMd,
          defaultOpen: true,
        }),
      ),
    );

    expect(html.match(/<ol class="md-list" start="0">/g)).toHaveLength(1);
    expect(html.match(/<ol class="md-list">/g)).toBeNull();
    expect(html.match(/<ul class="md-list md-list-nested">/g)).toHaveLength(2);
    expect(html).toContain('Inspect baseline');
    expect(html).toContain('Verify 1-space indent');
    expect(html).toContain('Apply minimal fix');
  });

  it('traverses nested list children cleanly in visitMarkdownHighlightSegments', () => {
    const md = [
      '0. Zero root',
      '   - Branch A',
      '    - Leaf **bold** token',
      '   - Branch B',
      '1. Second root',
    ].join('\n');

    const segments: string[] = [];
    visitMarkdownHighlightSegments(md, (seg) => segments.push(seg));
    const joined = segments.join(' | ');
    expect(joined).toContain('Zero root');
    expect(joined).toContain('Branch A');
    expect(joined).toContain('bold');
    expect(joined).toContain('Branch B');
    expect(joined).toContain('Second root');
    expect(joined.indexOf('Zero root')).toBeLessThan(joined.indexOf('Branch A'));
    expect(joined.indexOf('Branch A')).toBeLessThan(joined.indexOf('bold'));
    expect(joined.indexOf('bold')).toBeLessThan(joined.indexOf('Branch B'));
    expect(joined.indexOf('Branch B')).toBeLessThan(joined.indexOf('Second root'));
  });

  it('preserves streaming parity and text fidelity for nested lists', () => {
    const md = [
      '0. Prepare release',
      '   - Run unit tests',
      '    - Check `buildListTree`',
      '   - Update changelog',
      '1. Open pull request',
    ].join('\n');

    const expectedBlocks = splitMarkdownBlocks(md);
    let cache = { settledPrefix: '', settledBlocks: [] as string[] };
    for (let cut = 1; cut <= md.length; cut += 5) {
      const partial = md.slice(0, cut);
      const stepped = stepStreamingMarkdownCache(cache, partial);
      cache = stepped.nextCache;
      expect(stepped.blocks).toEqual(splitMarkdownBlocks(partial));
    }
    expect(stepStreamingMarkdownCache(cache, md).blocks).toEqual(expectedBlocks);

    const html = renderMarkdownHtml(md);
    const plainText = html.replace(/<[^>]+>/g, '\n').replace(/\n+/g, '\n').trim();
    expect(plainText).toContain('Prepare release');
    expect(plainText).toContain('Run unit tests');
    expect(plainText).toContain('buildListTree');
    expect(plainText).toContain('Update changelog');
    expect(plainText).toContain('Open pull request');
  });
});
