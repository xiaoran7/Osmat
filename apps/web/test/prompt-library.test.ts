import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { normalizePromptSnippets, type PromptSnippet } from '@osmat/protocol';
import {
  createPromptSnippetItem,
  deletePromptSnippetItem,
  filterPromptSnippets,
  insertTextAtCursor,
  movePromptSnippetItem,
  updatePromptSnippetItem,
} from '../src/state/promptSnippetsStore';
import { ComposerPromptPicker } from '../src/components/ComposerPromptPicker';
import { ComposerVariableFillPopover } from '../src/components/ComposerVariableFillPopover';

const SAMPLE_SNIPPETS: PromptSnippet[] = [
  {
    id: 'ps_1',
    title: 'PR Security Review',
    description: 'Audit diff for auth and injection issues',
    body: 'Review branch {{branch=main}} focusing on ${focus}.',
    agentIds: [],
    order: 0,
    updatedAt: '2026-12-26T00:00:00.000Z',
  },
  {
    id: 'ps_2',
    title: 'Codex Refactor',
    description: 'Scoped to Codex only',
    body: 'Refactor {{module}} cleanly.',
    agentIds: ['codex'],
    order: 1,
    updatedAt: '2026-12-26T00:00:00.000Z',
  },
];

describe('client-synced prompt library store and popover UI', () => {
  it('normalizes, creates, updates, reorders, and deletes prompt snippets deterministically', () => {
    const created = createPromptSnippetItem([], {
      title: '  Standup  ',
      description: 'Daily summary',
      body: 'Summarize {{day=today}}',
      agentIds: ['osmat', 'osmat', ' '],
    });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      title: 'Standup',
      description: 'Daily summary',
      body: 'Summarize {{day=today}}',
      agentIds: ['osmat'],
      order: 0,
    });

    const withSecond = createPromptSnippetItem(created, {
      title: 'Release Check',
      body: 'Check ${version}',
    });
    expect(withSecond.map((s) => s.title)).toEqual(['Standup', 'Release Check']);

    const moved = movePromptSnippetItem(withSecond, withSecond[1]!.id, 'up');
    expect(moved.map((s) => s.title)).toEqual(['Release Check', 'Standup']);
    expect(moved.map((s) => s.order)).toEqual([0, 1]);

    const updated = updatePromptSnippetItem(moved, moved[0]!.id, {
      title: 'Release Checklist',
      agentIds: ['codex'],
    });
    expect(updated[0]?.title).toBe('Release Checklist');
    expect(updated[0]?.agentIds).toEqual(['codex']);

    const deleted = deletePromptSnippetItem(updated, updated[0]!.id);
    expect(deleted).toHaveLength(1);
    expect(deleted[0]?.title).toBe('Standup');
    expect(deleted[0]?.order).toBe(0);
  });

  it('filters snippets by active agent and search query', () => {
    const forOsmat = filterPromptSnippets(SAMPLE_SNIPPETS, { activeAgentId: 'osmat' });
    expect(forOsmat.map((s) => s.id)).toEqual(['ps_1']);

    const forCodex = filterPromptSnippets(SAMPLE_SNIPPETS, { activeAgentId: 'codex' });
    expect(forCodex.map((s) => s.id)).toEqual(['ps_1', 'ps_2']);

    const searched = filterPromptSnippets(SAMPLE_SNIPPETS, {
      query: 'refactor',
      activeAgentId: 'osmat',
      includeOtherAgents: true,
    });
    expect(searched.map((s) => s.id)).toEqual(['ps_2']);
  });

  it('inserts expanded text at the textarea cursor position without clearing surrounding draft', () => {
    expect(insertTextAtCursor('Context:  please check', 'Review main', 9, 9)).toEqual({
      nextText: 'Context: Review main please check',
      nextCursor: 20,
    });
    expect(insertTextAtCursor('Hello old world', 'new', 6, 9)).toEqual({
      nextText: 'Hello new world',
      nextCursor: 9,
    });
  });

  it('deduplicates malformed or duplicate IDs during normalization', () => {
    const normalized = normalizePromptSnippets([
      { id: 'dup', title: 'First', body: 'Body 1', order: 5 },
      { id: 'dup', title: 'Duplicate', body: 'Body 2', order: 1 },
      { id: '', title: 'Missing ID', body: 'Body 3' },
      { id: 'ok', title: 'Second', body: 'Body 4', order: 0 },
    ]);
    expect(normalized.map((s) => [s.id, s.order])).toEqual([
      ['ok', 0],
      ['dup', 1],
    ]);
  });

  it('fills a __proto__ variable in both the input and the prompt preview', () => {
    const html = renderToStaticMarkup(
      createElement(ComposerVariableFillPopover, {
        request: {
          title: 'Example',
          template: 'Value: {{__proto__=default}}',
          variables: [{ name: '__proto__', defaultValue: 'default' }],
          mode: 'insert',
        },
        isEn: true,
        onConfirm: () => {},
        onClose: () => {},
      }),
    );
    expect(html).toContain('value="default"');
    expect(html).toContain('Value: default');
  });

  it('renders bilingual ComposerPromptPicker and ComposerVariableFillPopover without portals', () => {
    const pickerHtmlZh = renderToStaticMarkup(
      createElement(ComposerPromptPicker, {
        snippets: SAMPLE_SNIPPETS,
        activeAgentId: 'osmat',
        isEn: false,
        onSelectSnippet: () => {},
        onClose: () => {},
      }),
    );
    expect(pickerHtmlZh).toContain('提示词库');
    expect(pickerHtmlZh).toContain('PR Security Review');
    expect(pickerHtmlZh).toContain('2 变量');
    expect(pickerHtmlZh).toContain('当前 Agent');

    const varHtmlEn = renderToStaticMarkup(
      createElement(ComposerVariableFillPopover, {
        request: {
          title: 'PR Security Review',
          template: 'Review branch {{branch=main}} focusing on ${focus}.',
          variables: [
            { name: 'branch', defaultValue: 'main' },
            { name: 'focus' },
          ],
          mode: 'insert',
        },
        isEn: true,
        onConfirm: () => {},
        onClose: () => {},
      }),
    );
    expect(varHtmlEn).toContain('role="dialog"');
    expect(varHtmlEn).toContain('branch');
    expect(varHtmlEn).toContain('focus');
    expect(varHtmlEn).toContain('Review branch main focusing on .');
    expect(varHtmlEn).toContain('Insert');
  });
});
