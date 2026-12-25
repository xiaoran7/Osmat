/**
 * Regression suite for local session timeline entry counting in SettingsUsagePanel:
 * - `getSessionEntryCount` across summary-only, hydrated, and invalid `entryCount` payloads
 * - `SettingsUsagePanel` (`local` sub-view) aggregation with archived-session exclusion
 * - `pruneCachedSessionEntries` preserving `entryCount` on LRU-evicted hydrated sessions
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { SettingsUsagePanel } from '../src/components/SettingsUsagePanel';
import { I18nProvider } from '../src/i18n/messages';
import { getSessionEntryCount, pruneCachedSessionEntries } from '../src/state/productSessionTree';
import type { OsmatProductStore } from '../src/types/product';

function makeEntries(sessionId: string, count: number): SessionTreeEntry[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${sessionId}-e${idx + 1}`,
    parentId: idx === 0 ? null : `${sessionId}-e${idx}`,
    kind: idx % 2 === 0 ? 'user' : 'assistant',
    content: `entry ${idx + 1}`,
    timestamp: '2026-12-25T12:00:00.000Z',
  }));
}

function makeSession(
  sessionId: string,
  opts: {
    archived?: boolean;
    entriesCount?: number;
    entryCount?: unknown;
  } = {},
): PersistentChatSession {
  const base: PersistentChatSession = {
    sessionId,
    title: `Session ${sessionId}`,
    pinned: false,
    archived: Boolean(opts.archived),
    workspaceLabel: '',
    modelId: 'gpt-5',
    harnessMode: 'balanced',
    executionPlane: 'desktop',
    createdAt: '2026-12-25T12:00:00.000Z',
    updatedAt: '2026-12-25T12:00:00.000Z',
    entries: makeEntries(sessionId, opts.entriesCount ?? 0),
    todos: [],
  };
  if ('entryCount' in opts) {
    return Object.assign(base, { entryCount: opts.entryCount });
  }
  return base;
}

function makeMinimalStore(sessions: PersistentChatSession[]): OsmatProductStore {
  return {
    sessions,
    checkpoints: [{ id: 'cp-1' }, { id: 'cp-2' }],
    models: [{ id: 'gpt-5' }, { id: 'claude-sonnet' }, { id: 'gemini-pro' }],
    settings: {
      hasAgentHubAuth: false,
      agentHubBaseUrl: '',
    },
    pushToast: () => {},
  } as unknown as OsmatProductStore;
}

function renderLocalUsageRows(sessions: PersistentChatSession[]): Map<string, string> {
  const html = renderToStaticMarkup(
    createElement(
      I18nProvider,
      { locale: 'en', setLocale: () => {} },
      createElement(SettingsUsagePanel, {
        store: makeMinimalStore(sessions),
        subView: 'local',
        onNavigate: () => {},
      }),
    ),
  );
  const rows = new Map<string, string>();
  const rowRe = /<span class="ht-row-title">([^<]+)<\/span><\/span><span class="ht-row-value tabular">([^<]+)<\/span>/g;
  for (const match of html.matchAll(rowRe)) {
    rows.set(match[1]!, match[2]!);
  }
  return rows;
}

describe('getSessionEntryCount', () => {
  it('uses valid entryCount for summary-only sessions and prefers larger loaded entries.length', () => {
    expect(getSessionEntryCount(makeSession('summary', { entriesCount: 0, entryCount: 18 }))).toBe(18);
    expect(getSessionEntryCount(makeSession('hydrated-newer', { entriesCount: 7, entryCount: 4 }))).toBe(7);
    expect(getSessionEntryCount(makeSession('hydrated-plain', { entriesCount: 5 }))).toBe(5);
  });

  it('ignores invalid entryCount values (undefined, NaN, negative, Infinity) and falls back to entries.length', () => {
    expect(getSessionEntryCount(makeSession('undef', { entriesCount: 2, entryCount: undefined }))).toBe(2);
    expect(getSessionEntryCount(makeSession('nan', { entriesCount: 3, entryCount: Number.NaN }))).toBe(3);
    expect(getSessionEntryCount(makeSession('neg', { entriesCount: 1, entryCount: -10 }))).toBe(1);
    expect(getSessionEntryCount(makeSession('inf', { entriesCount: 4, entryCount: Number.POSITIVE_INFINITY }))).toBe(4);
    expect(getSessionEntryCount(makeSession('ninf', { entriesCount: 0, entryCount: Number.NEGATIVE_INFINITY }))).toBe(0);
  });
});

describe('SettingsUsagePanel local sub-view', () => {
  it('aggregates summary-only and hydrated sessions while excluding archived sessions', () => {
    const sessions = [
      makeSession('summary-1', { entriesCount: 0, entryCount: 12 }),
      makeSession('summary-2', { entriesCount: 0, entryCount: 8 }),
      makeSession('hydrated-newer', { entriesCount: 6, entryCount: 4 }),
      makeSession('archived-summary', { archived: true, entriesCount: 0, entryCount: 40 }),
      makeSession('archived-hydrated', { archived: true, entriesCount: 9, entryCount: 9 }),
    ];

    const rows = renderLocalUsageRows(sessions);
    expect(rows.get('Active Local Sessions')).toBe('3');
    expect(rows.get('Archived Sessions')).toBe('2');
    expect(rows.get('Timeline Entries')).toBe('26');
    expect(rows.get('Saved Checkpoints')).toBe('2');
    expect(rows.get('Available Models')).toBe('3');
  });

  it('falls back to loaded entries.length when entryCount is invalid', () => {
    const sessions = [
      makeSession('undef', { entriesCount: 2, entryCount: undefined }),
      makeSession('nan', { entriesCount: 3, entryCount: Number.NaN }),
      makeSession('neg', { entriesCount: 0, entryCount: -5 }),
      makeSession('inf', { entriesCount: 4, entryCount: Number.POSITIVE_INFINITY }),
      makeSession('valid', { entriesCount: 0, entryCount: 11 }),
    ];

    const rows = renderLocalUsageRows(sessions);
    expect(rows.get('Active Local Sessions')).toBe('5');
    expect(rows.get('Timeline Entries')).toBe('20');
  });
});

describe('pruneCachedSessionEntries entryCount preservation', () => {
  it('preserves entryCount on LRU-evicted sessions so SettingsUsagePanel keeps accurate totals', () => {
    const sessions = Array.from({ length: 12 }, (_, idx) => {
      const id = `s-${idx + 1}`;
      const entriesCount = idx + 2; // 2, 3, ..., 13 => sum = 90
      return makeSession(id, {
        entriesCount,
        ...(idx === 0 ? { entryCount: 10 } : {}), // s-1 has higher summary entryCount (10 > 2) => total = 98
      });
    });

    const lruOrder = sessions.map((s) => s.sessionId);
    const pruned = pruneCachedSessionEntries(lruOrder, sessions, 's-12', null, true);

    const evictedFirst = pruned.find((s) => s.sessionId === 's-1') as PersistentChatSession & { entryCount?: number };
    const evictedSecond = pruned.find((s) => s.sessionId === 's-2') as PersistentChatSession & { entryCount?: number };
    const retainedActive = pruned.find((s) => s.sessionId === 's-12')!;

    expect(evictedFirst.entries).toEqual([]);
    expect(evictedFirst.entryCount).toBe(10);
    expect(evictedSecond.entries).toEqual([]);
    expect(evictedSecond.entryCount).toBe(3);
    expect(retainedActive.entries).toHaveLength(13);

    const rows = renderLocalUsageRows(pruned);
    expect(rows.get('Active Local Sessions')).toBe('12');
    expect(rows.get('Timeline Entries')).toBe('98');
  });
});
