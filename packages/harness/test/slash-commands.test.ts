import { describe, expect, it } from 'vitest';
import {
  expandSlashCommandPrompt,
  expandSlashCommandTemplate,
  isValidSlashCommandSlug,
  parseSlashCommandMarkdown,
  serializeSlashCommandMarkdown,
  validateSlashCommandSlug,
} from '../src/slash-commands.js';

describe('isomorphic Markdown slash commands (packages/harness)', () => {
  it('validates command slugs, rejects path traversal, and prevents built-in shadowing', () => {
    expect(isValidSlashCommandSlug('summarize')).toBe(true);
    expect(isValidSlashCommandSlug('review-pr_2')).toBe(true);
    expect(isValidSlashCommandSlug('a')).toBe(true);

    expect(validateSlashCommandSlug('../escape')).toMatchObject({ ok: false, code: 'invalid_slug' });
    expect(validateSlashCommandSlug('sub/cmd')).toMatchObject({ ok: false, code: 'invalid_slug' });
    expect(validateSlashCommandSlug('sub\\cmd')).toMatchObject({ ok: false, code: 'invalid_slug' });
    expect(validateSlashCommandSlug('UpperCase')).toMatchObject({ ok: false, code: 'invalid_slug' });
    expect(validateSlashCommandSlug('-leading-dash')).toMatchObject({ ok: false, code: 'invalid_slug' });
    expect(validateSlashCommandSlug('')).toMatchObject({ ok: false, code: 'invalid_slug' });

    for (const reserved of ['compact', 'new', 'review', 'tree']) {
      expect(validateSlashCommandSlug(reserved)).toMatchObject({ ok: false, code: 'reserved_builtin' });
    }
  });

  it('parses YAML frontmatter description (including quoted and folded) and falls back cleanly', () => {
    const withFrontmatter = [
      '---',
      'description: "Review PR changes with security checklist"',
      '---',
      '',
      'Please review the diff focusing on $ARGUMENTS.',
    ].join('\n');
    expect(parseSlashCommandMarkdown(withFrontmatter)).toEqual({
      description: 'Review PR changes with security checklist',
      body: 'Please review the diff focusing on $ARGUMENTS.',
    });

    const withFolded = [
      '---',
      'description: >',
      '  Summarize recent commits',
      '  for daily standup',
      '---',
      '',
      'List all changes since yesterday.',
    ].join('\n');
    expect(parseSlashCommandMarkdown(withFolded)).toEqual({
      description: 'Summarize recent commits for daily standup',
      body: 'List all changes since yesterday.',
    });

    const noFrontmatter = '# Standup\n\nSummarize yesterday and today.\n';
    expect(parseSlashCommandMarkdown(noFrontmatter)).toEqual({
      description: 'Summarize yesterday and today.',
      body: '# Standup\n\nSummarize yesterday and today.',
    });

    expect(parseSlashCommandMarkdown('---\ndescription: Empty\n---\n   ')).toBeNull();
  });

  it('round-trips serialized Markdown frontmatter safely', () => {
    const md = serializeSlashCommandMarkdown({
      description: 'Summarize "auth" & diff',
      body: 'Focus on $ARGUMENTS',
    });
    expect(parseSlashCommandMarkdown(md)).toEqual({
      description: 'Summarize "auth" & diff',
      body: 'Focus on $ARGUMENTS',
    });
  });

  it('keeps leading Markdown dividers in a template with no description', () => {
    for (const body of ['---\nSummarize $ARGUMENTS\n---', '---\nSummarize $ARGUMENTS\n---\nRetain details']) {
      const markdown = serializeSlashCommandMarkdown({ body: body.replaceAll('\n', '\r\n') });
      expect(parseSlashCommandMarkdown(markdown)?.body).toBe(body);
    }
    expect(serializeSlashCommandMarkdown({ body: 'Plain' })).toBe('Plain\n');
  });

  it('expands $ARGUMENTS literally (safe against regex $&/$$) or appends trailing text when absent', () => {
    expect(expandSlashCommandTemplate('Summarize $ARGUMENTS carefully.', '  focus on auth  ')).toBe(
      'Summarize focus on auth carefully.',
    );
    expect(expandSlashCommandTemplate('Check $ARGUMENTS and re-verify $ARGUMENTS', 'price $& $$ $1')).toBe(
      'Check price $& $$ $1 and re-verify price $& $$ $1',
    );
    expect(expandSlashCommandTemplate('Run full release checklist.', 'v2.11.0')).toBe(
      'Run full release checklist.\n\nv2.11.0',
    );
    expect(expandSlashCommandTemplate('Run full release checklist.', '   ')).toBe(
      'Run full release checklist.',
    );
    expect(expandSlashCommandTemplate('Summarize $ARGUMENTS', '')).toBe('Summarize');
  });

  it('expands matching custom slash command prompts and leaves built-ins and unknown commands untouched', () => {
    const commands = [
      { id: 'summarize', body: 'Summarize the following context: $ARGUMENTS' },
      { id: 'standup', body: 'Generate a concise daily standup update.' },
    ];

    expect(expandSlashCommandPrompt('/summarize focus on auth', commands)).toEqual({
      expanded: true,
      commandId: 'summarize',
      text: 'Summarize the following context: focus on auth',
    });
    expect(expandSlashCommandPrompt('/standup backend tasks', commands)).toEqual({
      expanded: true,
      commandId: 'standup',
      text: 'Generate a concise daily standup update.\n\nbackend tasks',
    });
    expect(expandSlashCommandPrompt('/compact keep auth decisions', commands)).toEqual({
      expanded: false,
      text: '/compact keep auth decisions',
    });
    expect(expandSlashCommandPrompt('/unknown arg', commands)).toEqual({
      expanded: false,
      text: '/unknown arg',
    });
    expect(expandSlashCommandPrompt('plain message', commands)).toEqual({
      expanded: false,
      text: 'plain message',
    });
  });

  it('skips caller-provided reservedIds while expanding non-colliding custom commands', () => {
    const commands = [
      { id: 'goal', body: 'Hijacked goal: $ARGUMENTS' },
      { id: 'init', body: 'Hijacked init: $ARGUMENTS' },
      { id: 'summarize', body: 'Summarize: $ARGUMENTS' },
    ];
    const reserved = new Set(['goal', 'init']);

    expect(expandSlashCommandPrompt('/goal pause', commands, reserved)).toEqual({
      expanded: false,
      text: '/goal pause',
    });
    expect(expandSlashCommandPrompt('/INIT now', commands, reserved)).toEqual({
      expanded: false,
      text: '/INIT now',
    });
    expect(expandSlashCommandPrompt('/summarize auth flow', commands, reserved)).toEqual({
      expanded: true,
      commandId: 'summarize',
      text: 'Summarize: auth flow',
    });
    expect(expandSlashCommandPrompt('/goal pause', commands)).toEqual({
      expanded: true,
      commandId: 'goal',
      text: 'Hijacked goal: pause',
    });
  });
});
