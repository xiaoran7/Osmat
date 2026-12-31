import { describe, expect, it } from 'vitest';
import type { PersistentChatSession, SessionTreeEntry } from '@osmat/protocol';
import { knownSessionEntryCount, pruneCachedSessionEntries } from '../src/state/productSessionTree';

function session(id: string, loaded: number, entryCount?: number): PersistentChatSession {
  const entries = Array.from({ length: loaded }, (_, index): SessionTreeEntry => ({
    id: `${id}-${index}`, parentId: null, kind: 'assistant', timestamp: '2026-01-01T00:00:00Z', harnessMode: 'pi-sovereign',
  }));
  return { sessionId: id, entries, entryCount } as PersistentChatSession;
}

describe('local usage count on summaries and cache eviction', () => {
  it('tolerates incomplete old records and accounts for tool input text', () => {
    const rows = ['active', 'old', 'tool'].map(id => session(id, 1));
    Object.assign(rows[1]!.entries[0]!, { images: [null, {}], documents: [{}], thinkingBlocks: [{}], toolCalls: {} });
    rows[2]!.entries[0]!.toolInput = { content: 'x'.repeat(5_000_000) };
    const pruned = pruneCachedSessionEntries(['old', 'tool'], rows, 'active', null, true);
    expect(pruned.map(row => row.entries.length)).toEqual([1, 1, 0]);
  });

  it('drops oversized inactive histories only when they can be reloaded', () => {
    const rows = ['active', 'streaming', 'small', 'large'].map(id => session(id, 1, 32));
    const image = { mediaType: 'image/png' as const, dataBase64: 'x'.repeat(5 * 1024 * 1024) };
    rows[3]!.entries[0]!.images = [image];
    const order = rows.map(row => row.sessionId);
    const prune = (enabled: boolean) => pruneCachedSessionEntries(order, rows, 'active', 'streaming', enabled);
    const pruned = prune(true);
    expect(pruned.map(row => row.entries.length)).toEqual([1, 1, 1, 0]);
    expect(pruned[3]!.entryCount).toBe(32);
    expect(pruned[2]).toBe(rows[2]);
    rows[0]!.entries[0]!.images = [image];
    rows[1]!.entries[0]!.images = [image];
    expect(prune(true).map(row => row.entries.length)).toEqual([1, 1, 0, 0]);
    expect(prune(false)).toBe(rows);
  });

  it('counts summary rows and hydrated rows without double counting', () => {
    const rows = [session('a', 0, 12), session('b', 0, 8), session('c', 6)];
    expect(rows.reduce((total, row) => total + knownSessionEntryCount(row), 0)).toBe(26);
    expect(knownSessionEntryCount(session('new', 7, 4))).toBe(7);
    const shortened = { ...session('short', 12, 12), entries: session('short', 3).entries, entryCount: 3 };
    expect(knownSessionEntryCount(shortened)).toBe(3);
    for (const invalid of [NaN, -1, Infinity, 1.5]) expect(knownSessionEntryCount(session('x', 2, invalid))).toBe(2);
  });

  it('retains message counts when pruning the hydrated conversation cache', () => {
    const rows = Array.from({ length: 12 }, (_, i) => session(String(i), i + 1));
    const sum = (sessions: PersistentChatSession[]) => sessions.reduce((total, row) => total + knownSessionEntryCount(row), 0);
    const pruned = pruneCachedSessionEntries(rows.map(row => row.sessionId), rows, '11', null, true);
    expect(pruned.filter(row => row.entries.length > 0)).toHaveLength(10);
    expect(sum(pruned)).toBe(sum(rows));
    expect(knownSessionEntryCount(pruned[0]!)).toBe(1);
  });
});
