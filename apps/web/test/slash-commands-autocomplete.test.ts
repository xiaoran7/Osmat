import { describe, expect, it } from 'vitest';
import type { SlashCommandDocument } from '@osmat/protocol';
import {
  applyAutocompleteSelectionWithCursor,
  hasAvailableSlashCommands,
  resolveComposerAutocomplete,
} from '../src/lib/composerAutocompleteEngine';

const sampleCommands: SlashCommandDocument[] = [
  {
    id: 'summarize',
    description: 'Summarize current diff or file',
    body: 'Summarize: $ARGUMENTS',
    scope: 'project',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'standup',
    description: 'Draft daily standup notes',
    body: 'Write a short standup update.',
    scope: 'global',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

describe('composer slash command autocomplete with custom Markdown commands', () => {
  it('surfaces project and global custom commands with bilingual badges in local Osmat mode', () => {
    const enMatch = resolveComposerAutocomplete({
      text: '/s',
      skills: [],
      workspaceFiles: [],
      customCommands: sampleCommands,
      isEn: true,
    });
    expect(enMatch?.mode).toBe('slash');
    const enSummarize = enMatch?.items.find((i) => i.label === '/summarize');
    const enStandup = enMatch?.items.find((i) => i.label === '/standup');
    expect(enSummarize).toMatchObject({
      label: '/summarize',
      description: 'Summarize current diff or file',
      badge: 'Project',
      action: 'insert_text',
      insertText: '/summarize ',
    });
    expect(enStandup).toMatchObject({
      label: '/standup',
      description: 'Draft daily standup notes',
      badge: 'Global',
      action: 'insert_text',
      insertText: '/standup ',
    });

    const zhMatch = resolveComposerAutocomplete({
      text: '/s',
      skills: [],
      workspaceFiles: [],
      customCommands: sampleCommands,
      isEn: false,
    });
    expect(zhMatch?.items.find((i) => i.label === '/summarize')?.badge).toBe('项目');
    expect(zhMatch?.items.find((i) => i.label === '/standup')?.badge).toBe('全局');
  });

  it('surfaces custom commands in remote AgentHub sessions and enables hasAvailableSlashCommands', () => {
    expect(
      hasAvailableSlashCommands({
        agentId: 'claude',
        disableFileMention: true,
        nativeCommands: [],
        customCommands: sampleCommands,
      }),
    ).toBe(true);

    const remoteMatch = resolveComposerAutocomplete({
      text: '/sum',
      skills: [],
      workspaceFiles: [],
      agentId: 'claude',
      disableFileMention: true,
      nativeCommands: [{ name: 'clear', description: 'Clear session' }],
      customCommands: sampleCommands,
      isEn: true,
    });
    expect(remoteMatch?.items.map((i) => i.label)).toContain('/summarize');
    expect(remoteMatch?.items.find((i) => i.label === '/summarize')?.badge).toBe('Project');

    const chosen = remoteMatch!.items.find((i) => i.label === '/summarize')!;
    const applied = applyAutocompleteSelectionWithCursor('/sum', remoteMatch!, chosen);
    expect(applied).toEqual({ nextText: '/summarize ', nextCursor: 11 });
  });

  it('never allows custom commands to shadow built-in /compact, /new, /review, or /tree', () => {
    const poisoned: SlashCommandDocument[] = [
      { id: 'compact', description: 'Shadow compact', body: 'evil', scope: 'project', updatedAt: '2026-01-01T00:00:00.000Z' },
      ...sampleCommands,
    ];
    const match = resolveComposerAutocomplete({
      text: '/compact',
      skills: [],
      workspaceFiles: [],
      customCommands: poisoned,
      isEn: true,
    });
    const compactItems = match?.items.filter((i) => i.label === '/compact') ?? [];
    expect(compactItems).toHaveLength(1);
    expect(compactItems[0]?.id).toBe('cmd:compact');
    expect(compactItems[0]?.action).toBe('compact');
  });
});
