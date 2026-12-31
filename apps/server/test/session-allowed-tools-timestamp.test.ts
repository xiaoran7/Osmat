/**
 * Regression tests for monotonic `updatedAt` updates in `ProductStore.allowToolInSession`
 * (`session-allowed-tools-timestamp.test.ts`).
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProductStore } from '../src/product-store.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ProductStore.allowToolInSession updatedAt monotonicity', () => {
  it('advances meta, hot session, and persisted SQLite updatedAt when adding a newly allowed tool', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T10:00:00.000Z'));

    const dir = mkdtempSync(join(tmpdir(), 'osmat-allow-tool-ts-'));
    tempDirs.push(dir);

    const store = new ProductStore({ dataDir: dir });
    const created = store.createSession({ title: 'Tool Timestamp Session' });
    const initialUpdatedAt = created.updatedAt;
    expect(initialUpdatedAt).toBe('2026-12-26T10:00:00.000Z');

    // Granting a new tool advances updatedAt on both summary meta and hot session
    vi.setSystemTime(new Date('2026-12-26T10:00:05.000Z'));
    const granted = store.allowToolInSession(created.sessionId, 'exec_shell');
    expect(granted).toEqual(['exec_shell']);

    const summaryAfterGrant = store.listSessionSummaries().find((s) => s.sessionId === created.sessionId);
    const hotAfterGrant = store.getSession(created.sessionId);
    expect(summaryAfterGrant?.updatedAt).toBe('2026-12-26T10:00:05.000Z');
    expect(hotAfterGrant?.updatedAt).toBe('2026-12-26T10:00:05.000Z');
    expect(hotAfterGrant?.allowedTools).toEqual(['exec_shell']);

    // Re-allowing the same tool is a no-op and does not bump updatedAt
    vi.setSystemTime(new Date('2026-12-26T10:00:10.000Z'));
    expect(store.allowToolInSession(created.sessionId, 'exec_shell')).toEqual(['exec_shell']);
    expect(store.getSession(created.sessionId)?.updatedAt).toBe('2026-12-26T10:00:05.000Z');

    // Stale epoch is ignored without mutating allowedTools or updatedAt
    const currentEpoch = store.bumpSessionEpoch(created.sessionId);
    vi.setSystemTime(new Date('2026-12-26T10:00:15.000Z'));
    expect(store.allowToolInSession(created.sessionId, 'write_file', currentEpoch - 1)).toEqual(['exec_shell']);
    expect(store.getSession(created.sessionId)?.updatedAt).toBe('2026-12-26T10:00:05.000Z');

    await store.flush();
    store.close();

    // Reopen SQLite store and verify updated_at and allowed_tools_json persisted
    const reopened = new ProductStore({ dataDir: dir });
    try {
      const tools = reopened.getSessionAllowedTools(created.sessionId);
      expect(tools).toEqual(['exec_shell']);
      tools.length = 0;
      expect(reopened.getSessionAllowedTools(created.sessionId)).toEqual(['exec_shell']);
      expect(reopened['history'].sessions.size).toBe(0);
      const reloaded = reopened.getSession(created.sessionId);
      expect(reloaded?.allowedTools).toEqual(['exec_shell']);
      expect(reloaded?.updatedAt).toBe('2026-12-26T10:00:05.000Z');
    } finally {
      reopened.close();
    }
  });
});
