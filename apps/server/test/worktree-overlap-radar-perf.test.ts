/**
 * Regression tests for worktree overlap radar deduplication, bounded concurrency, and batched SQLite updates.
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SqliteDatabaseLike } from '../src/product-sqlite-schema.js';
import { RepoArbiter } from '../src/repo-arbiter.js';
import { applySlotProbeUpdates, mapWithConcurrency, parseNumstatZ, probeSlotChanges } from '../src/worktree-git-helpers.js';
import { WorktreeSlotManager } from '../src/worktree-slot-manager.js';

const tempDirs: string[] = [];
const closables: Array<{ close: () => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(): string {
  const repo = makeTempDir('osmat-radar-perf-repo-');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
  git(['init']);
  git(['config', 'user.email', 'test@osmat.dev']);
  git(['config', 'user.name', 'Osmat Test']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', 'shared.ts'), 'export const VERSION = 1;\n', 'utf8');
  writeFileSync(join(repo, 'src', 'app.ts'), 'export const APP = true;\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  return repo;
}

function gitIn(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, windowsHide: true, stdio: 'pipe' });
}

afterEach(() => {
  for (const c of closables.splice(0)) c.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('parseNumstatZ', () => {
  it('parses text, binary, spaces, literal tabs, and Unicode paths from NUL-delimited numstat output', () => {
    const raw = [
      '12\t3\tsrc/normal.ts',
      '-\t-\tassets/logo binary.png',
      '4\t0\tdocs/has\ttab\tname.md',
      '7\t2\tsrc/中文 路径/模块.ts',
      '',
    ].join('\0');

    expect(parseNumstatZ(raw)).toEqual({
      files: [
        'src/normal.ts',
        'assets/logo binary.png',
        'docs/has\ttab\tname.md',
        'src/中文 路径/模块.ts',
      ],
      additions: 23,
      deletions: 5,
    });
  });

  it('returns empty results for empty or malformed input', () => {
    expect(parseNumstatZ('')).toEqual({ files: [], additions: 0, deletions: 0 });
    expect(parseNumstatZ('\0\0invalid-line\0')).toEqual({ files: [], additions: 0, deletions: 0 });
  });
});

describe('mapWithConcurrency', () => {
  it('preserves input order while enforcing the worker cap', async () => {
    const items = Array.from({ length: 12 }, (_, i) => i);
    let inFlight = 0;
    let maxInFlight = 0;

    const results = await mapWithConcurrency(items, 4, async (item) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, (12 - item) * 2));
      inFlight -= 1;
      return item * 10;
    });

    expect(results).toEqual(items.map((n) => n * 10));
    expect(maxInFlight).toBe(4);
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);
  });

  it('propagates errors and stops scheduling unstarted items', async () => {
    const started: number[] = [];
    await expect(
      mapWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (item) => {
        started.push(item);
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (item === 1) throw new Error('boom-1');
        return item;
      }),
    ).rejects.toThrow('boom-1');

    expect(started.length).toBeLessThan(6);
  });
});

describe('WorktreeSlotManager overlap radar batching, write skipping, and parity', () => {
  it('skips SQLite writes when slot stats are unchanged and batches changed slots in one transaction', async () => {
    const repo = initGitRepo();
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-radar-wt-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const s1 = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Slot 1' })).slot!;
    const s2 = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Slot 2' })).slot!;
    const s3 = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Slot 3' })).slot!;

    writeFileSync(join(s1.worktreePath, 'src', 'a.ts'), 'export const a = 1;\nexport const a2 = 2;\n', 'utf8');
    gitIn(s1.worktreePath, ['add', '.']);
    gitIn(s1.worktreePath, ['commit', '-m', 'slot 1 change']);
    writeFileSync(join(s2.worktreePath, 'src', 'b.ts'), 'export const b = 1;\n', 'utf8');

    const db = (mgr as unknown as { db: SqliteDatabaseLike }).db;
    const execSpy = vi.spyOn(db, 'exec');
    const prepareSpy = vi.spyOn(db, 'prepare');

    // First scan: s1 and s2 changed, s3 unchanged -> single BEGIN IMMEDIATE / COMMIT transaction
    const first = await mgr.scanOverlapRadar(repo);
    expect(first.slots).toHaveLength(3);
    const beginCalls = execSpy.mock.calls.filter(([sql]) => sql === 'BEGIN IMMEDIATE');
    const commitCalls = execSpy.mock.calls.filter(([sql]) => sql === 'COMMIT');
    expect(beginCalls).toHaveLength(1);
    expect(commitCalls).toHaveLength(1);

    const updatedAtBySlot = new Map(first.slots.map((s) => [s.slotId, s.updatedAt]));
    execSpy.mockClear();
    prepareSpy.mockClear();

    // Second scan with no changes: zero UPDATE statements, zero transactions, unchanged updatedAt
    const second = await mgr.scanOverlapRadar(repo);
    expect(second.slots).toHaveLength(3);
    expect(execSpy.mock.calls.filter(([sql]) => sql === 'BEGIN IMMEDIATE')).toHaveLength(0);
    const updatePrepares = prepareSpy.mock.calls.filter(([sql]) => sql.trimStart().toUpperCase().startsWith('UPDATE '));
    expect(updatePrepares).toHaveLength(0);
    for (const slot of second.slots) {
      expect(slot.updatedAt).toBe(updatedAtBySlot.get(slot.slotId));
    }

    // Direct inspectSlotChanges on unchanged slot also skips UPDATE
    prepareSpy.mockClear();
    const freshS1 = mgr.getSlot(s1.slotId)!;
    const inspected = await mgr.inspectSlotChanges(freshS1);
    expect(inspected.updatedAt).toBe(freshS1.updatedAt);
    expect(prepareSpy.mock.calls.filter(([sql]) => sql.trimStart().toUpperCase().startsWith('UPDATE '))).toHaveLength(0);
  });

  it('does not resurrect a concurrently closed slot when guarded UPDATE affects 0 rows', async () => {
    const repo = initGitRepo();
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-radar-close-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Concurrent Close' })).slot!;
    writeFileSync(join(slot.worktreePath, 'src', 'race.ts'), 'export const race = 1;\n', 'utf8');

    // Probe while active, then merge before applying probe updates
    const probe = await probeSlotChanges(slot);
    expect(probe.kind === 'inspected' && probe.changed).toBe(true);
    expect((await mgr.mergeSlot(slot.slotId, { cleanupAfterMerge: false })).ok).toBe(true);

    const db = (mgr as unknown as { db: SqliteDatabaseLike }).db;
    const [applied] = applySlotProbeUpdates(db, [probe], { batch: true });
    expect(applied?.status).toBe('merged');
    expect(mgr.getSlot(slot.slotId)?.status).toBe('merged');
  });

  it('produces exact multi-slot overlap radar parity across text, binary, spaces, and Unicode files', async () => {
    const repo = initGitRepo();
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-radar-parity-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    // Dirty file in main tree
    writeFileSync(join(repo, 'src', 'shared.ts'), 'export const VERSION = 2;\n', 'utf8');

    const slots = [];
    for (let i = 0; i < 6; i += 1) {
      slots.push((await mgr.createSlot({ repoPath: repo, taskTitle: `Worker ${i}` })).slot!);
    }

    // Slot 0: committed text + binary + Unicode + spaces, overlapping src/shared.ts with main & Slot 1
    writeFileSync(join(slots[0]!.worktreePath, 'src', 'shared.ts'), 'export const VERSION = 10;\nexport const EXTRA = 1;\n', 'utf8');
    writeFileSync(join(slots[0]!.worktreePath, 'src', '中文 空格.ts'), 'export const zh = 1;\n', 'utf8');
    writeFileSync(join(slots[0]!.worktreePath, 'src', 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    gitIn(slots[0]!.worktreePath, ['add', '.']);
    gitIn(slots[0]!.worktreePath, ['commit', '-m', 'slot 0 commit']);

    // Slot 1: uncommitted edit on src/shared.ts + new untracked file
    writeFileSync(join(slots[1]!.worktreePath, 'src', 'shared.ts'), 'export const VERSION = 20;\n', 'utf8');
    writeFileSync(join(slots[1]!.worktreePath, 'src', 'only-slot-1.ts'), 'export const s1 = 1;\n', 'utf8');

    // Slot 2 & 3: overlap on src/app.ts
    writeFileSync(join(slots[2]!.worktreePath, 'src', 'app.ts'), 'export const APP = false;\n', 'utf8');
    writeFileSync(join(slots[3]!.worktreePath, 'src', 'app.ts'), 'export const APP = "override";\n', 'utf8');

    const radar = await mgr.scanOverlapRadar(repo);
    expect(radar.mainDirtyFiles).toEqual(['src/shared.ts']);
    expect(radar.slots).toHaveLength(6);

    const r0 = radar.slots.find((s) => s.slotId === slots[0]!.slotId)!;
    expect(r0.changedFiles).toEqual(['src/blob.bin', 'src/shared.ts', 'src/中文 空格.ts']);
    expect(r0.additions).toBe(3);
    expect(r0.deletions).toBe(1);

    const r1 = radar.slots.find((s) => s.slotId === slots[1]!.slotId)!;
    expect(r1.changedFiles).toEqual(['src/only-slot-1.ts', 'src/shared.ts']);
    expect(r1.additions).toBe(1);
    expect(r1.deletions).toBe(1);

    expect(radar.overlaps.map((o) => ({ relPath: o.relPath, severity: o.severity, count: o.holders.length }))).toEqual([
      { relPath: 'src/app.ts', severity: 'critical', count: 2 },
      { relPath: 'src/shared.ts', severity: 'critical', count: 3 },
    ]);
  });
});
