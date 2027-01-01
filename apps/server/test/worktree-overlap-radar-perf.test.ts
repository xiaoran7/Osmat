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
import { CollabRuntime } from '../src/routes-collab.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';
import { applySlotProbeUpdates, mapWithConcurrency, parseNumstatZ, probeSlotChanges } from '../src/worktree-git-helpers.js';
import { buildOverlapConflictAlerts } from '../src/worktree-merge-helpers.js';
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

  it('isolates deleted baseBranch errors, excludes errored slots from overlaps, fails getSlotDiff, and recovers when restored', async () => {
    const repo = initGitRepo();
    gitIn(repo, ['branch', 'feature-base']);
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-radar-base-del-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const broken = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Broken Base', baseBranch: 'feature-base' })).slot!;
    const healthy = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Healthy Sibling' })).slot!;

    writeFileSync(join(broken.worktreePath, 'src', 'shared.ts'), 'export const VERSION = 11;\n', 'utf8');
    writeFileSync(join(healthy.worktreePath, 'src', 'shared.ts'), 'export const VERSION = 12;\n', 'utf8');

    const initial = await mgr.scanOverlapRadar(repo);
    expect(initial.overlaps.map((o) => o.relPath)).toEqual(['src/shared.ts']);

    // Delete the baseBranch referenced by `broken`
    gitIn(repo, ['branch', '-D', 'feature-base']);

    const degraded = await mgr.scanOverlapRadar(repo);
    expect(degraded.slots).toHaveLength(2);
    const degradedBroken = degraded.slots.find((s) => s.slotId === broken.slotId)!;
    const degradedHealthy = degraded.slots.find((s) => s.slotId === healthy.slotId)!;
    expect(degradedBroken.status).toBe('error');
    expect(degradedBroken.lastError).toBeTruthy();
    expect(mgr.getSlot(broken.slotId)?.status).toBe('error');
    expect(degradedHealthy.status).toBe('active');
    expect(degradedHealthy.changedFiles).toEqual(['src/shared.ts']);
    // Stale changedFiles on errored slot must not trigger false overlap alerts
    expect(degraded.overlaps).toEqual([]);

    const diffRes = await mgr.getSlotDiff(broken.slotId);
    expect(diffRes.ok).toBe(false);
    expect(diffRes.error).toBeTruthy();
    expect(diffRes.diff).toBeUndefined();

    // Restoring baseBranch recovers the errored slot back to active and clears lastError
    gitIn(repo, ['branch', 'feature-base']);
    const recovered = await mgr.scanOverlapRadar(repo);
    const recoveredBroken = recovered.slots.find((s) => s.slotId === broken.slotId)!;
    expect(recoveredBroken.status).toBe('active');
    expect(recoveredBroken.lastError).toBeUndefined();
    expect(mgr.getSlot(broken.slotId)?.status).toBe('active');
    expect(mgr.getSlot(broken.slotId)?.lastError).toBeUndefined();
    expect(recovered.overlaps.map((o) => o.relPath)).toEqual(['src/shared.ts']);
  });

  it('isolates deleted <slot>/.git metadata errors so healthy siblings still appear in overlap radar', async () => {
    const repo = initGitRepo();
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-radar-nogit-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const corrupt = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Corrupt Worktree' })).slot!;
    const healthy = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Healthy Worktree' })).slot!;
    writeFileSync(join(healthy.worktreePath, 'src', 'app.ts'), 'export const APP = false;\n', 'utf8');

    // Remove .git pointer file inside corrupt worktree while leaving directory present
    rmSync(join(corrupt.worktreePath, '.git'), { force: true });

    const radar = await mgr.scanOverlapRadar(repo);
    expect(radar.slots).toHaveLength(2);
    const corruptView = radar.slots.find((s) => s.slotId === corrupt.slotId)!;
    const healthyView = radar.slots.find((s) => s.slotId === healthy.slotId)!;
    expect(corruptView.status).toBe('error');
    expect(corruptView.lastError).toBeTruthy();
    expect(healthyView.status).toBe('active');
    expect(healthyView.changedFiles).toEqual(['src/app.ts']);

    const diffRes = await mgr.getSlotDiff(corrupt.slotId);
    expect(diffRes.ok).toBe(false);
    expect(diffRes.error).toBeTruthy();
  });

  it('reclaims leases, prunes git worktrees, and deletes osmat/slot/* branches when slot folders are deleted externally', async () => {
    const repo = initGitRepo();
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-radar-missing-cleanup-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const s1 = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Deleted Via Radar', ownerRunId: 'run-missing-1' })).slot!;
    const s2 = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Deleted Via Inspect', ownerRunId: 'run-missing-2' })).slot!;
    const healthy = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Healthy Keeper', ownerRunId: 'run-healthy' })).slot!;

    expect(arbiter.listActiveLeases(s1.repoKey).map((l) => l.runId).sort()).toEqual([
      'run-healthy',
      'run-missing-1',
      'run-missing-2',
    ]);

    // Externally delete s1 folder and trigger scanOverlapRadar
    rmSync(s1.worktreePath, { recursive: true, force: true });
    const radar = await mgr.scanOverlapRadar(repo);
    expect(radar.slots.map((s) => s.slotId).sort()).toEqual([healthy.slotId, s2.slotId].sort());
    expect(mgr.getSlot(s1.slotId)?.status).toBe('removed');
    expect(arbiter.listActiveLeases(s1.repoKey).map((l) => l.runId).sort()).toEqual(['run-healthy', 'run-missing-2']);

    const wtListAfterRadar = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' });
    expect(wtListAfterRadar).not.toContain(s1.slotId);
    expect(wtListAfterRadar).not.toContain('prunable');
    const branchAfterRadar = execFileSync('git', ['branch', '--list', s1.branchName], { cwd: repo, encoding: 'utf8' }).trim();
    expect(branchAfterRadar).toBe('');

    // Externally delete s2 folder and trigger inspectSlotChanges directly
    rmSync(s2.worktreePath, { recursive: true, force: true });
    const inspected = await mgr.inspectSlotChanges(s2);
    expect(inspected.status).toBe('removed');
    expect(arbiter.listActiveLeases(s2.repoKey).map((l) => l.runId)).toEqual(['run-healthy']);
    const wtListAfterInspect = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' });
    expect(wtListAfterInspect).not.toContain(s2.slotId);
    expect(wtListAfterInspect).not.toContain('prunable');
    const branchAfterInspect = execFileSync('git', ['branch', '--list', s2.branchName], { cwd: repo, encoding: 'utf8' }).trim();
    expect(branchAfterInspect).toBe('');
  });

  it('skips missing-slot cleanup when guarded SQLite update affects 0 rows due to concurrent merge', async () => {
    const repo = initGitRepo();
    const arbiter = new RepoArbiter();
    const worktreesRoot = makeTempDir('osmat-radar-merge-guard-');
    const mgr = new WorktreeSlotManager({ arbiter, worktreesRoot });
    closables.push(arbiter, mgr);

    const slot = (await mgr.createSlot({ repoPath: repo, taskTitle: 'Merged Before Missing', ownerRunId: 'run-merge-guard' })).slot!;
    writeFileSync(join(slot.worktreePath, 'src', 'merged.ts'), 'export const M = 1;\n', 'utf8');
    expect((await mgr.mergeSlot(slot.slotId, { cleanupAfterMerge: false })).ok).toBe(true);
    expect(mgr.getSlot(slot.slotId)?.status).toBe('merged');

    // Remove worktree directory externally while keeping branch; stale pre-merge snapshot sees missing path
    rmSync(slot.worktreePath, { recursive: true, force: true });
    const inspected = await mgr.inspectSlotChanges(slot);
    expect(inspected.status).toBe('merged');
    expect(mgr.getSlot(slot.slotId)?.status).toBe('merged');

    // Because guarded UPDATE affected 0 rows, missing-slot cleanup must not delete the retained merged branch
    const retainedBranch = execFileSync('git', ['branch', '--list', slot.branchName], { cwd: repo, encoding: 'utf8' }).trim();
    expect(retainedBranch).toContain(slot.branchName);
  });
});

describe('WorktreeSlotManager overlap radar main-tree lease attribution', () => {
  function initAuthBillingRepo(): string {
    const repo = makeTempDir('osmat-radar-lease-repo-');
    const git = (args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
    git(['init']);
    git(['config', 'user.email', 'test@osmat.dev']);
    git(['config', 'user.name', 'Osmat Test']);
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'auth.ts'), 'export const AUTH = 1;\n', 'utf8');
    writeFileSync(join(repo, 'src', 'billing.ts'), 'export const BILLING = 1;\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'init']);
    return repo;
  }

  it('does not flag solo ordinary chat or disjoint parallel main-tree sessions as overlap conflicts', async () => {
    const repo = initAuthBillingRepo();
    const dataDir = makeTempDir('osmat-radar-lease-data-');
    const baseWs = new NodeWorkspaceOperations(repo);
    const runtime = new CollabRuntime({ workspace: baseWs, dataDir });
    closables.push(runtime);

    // 1. Solo ordinary chat editing src/auth.ts -> 0 overlaps
    const runA = runtime.prepareRunWorkspace({
      runId: 'run-solo-auth',
      sessionId: 'sess-solo-auth',
      workspaceRoot: repo,
      baseWorkspace: baseWs,
      agentLabel: 'Osmat',
      taskTitle: 'Update auth',
    });
    expect(runA.ok).toBe(true);
    expect((await runA.workspace.readFile({ path: 'src/auth.ts' })).ok).toBe(true);
    expect((await runA.workspace.writeFile({ path: 'src/auth.ts', content: 'export const AUTH = 2;\n' })).ok).toBe(true);

    const soloOverview = await runtime.getOverview(repo);
    expect(soloOverview.ok).toBe(true);
    expect(soloOverview.overview!.mainDirtyFiles).toEqual(['src/auth.ts']);
    expect(soloOverview.overview!.overlaps).toEqual([]);

    // 2. Second parallel session editing disjoint src/billing.ts -> still 0 overlaps
    const runB = runtime.prepareRunWorkspace({
      runId: 'run-disjoint-billing',
      sessionId: 'sess-disjoint-billing',
      workspaceRoot: repo,
      baseWorkspace: baseWs,
      agentLabel: 'Osmat',
      taskTitle: 'Update billing',
    });
    expect(runB.ok).toBe(true);
    expect((await runB.workspace.readFile({ path: 'src/billing.ts' })).ok).toBe(true);
    expect((await runB.workspace.writeFile({ path: 'src/billing.ts', content: 'export const BILLING = 2;\n' })).ok).toBe(true);

    const disjointOverview = await runtime.getOverview(repo);
    expect(disjointOverview.ok).toBe(true);
    expect(disjointOverview.overview!.mainDirtyFiles.sort()).toEqual(['src/auth.ts', 'src/billing.ts']);
    expect(disjointOverview.overview!.overlaps).toEqual([]);

    // 3. Second session also edits src/auth.ts -> 1 warning with 2 lease holders and no main holder; src/billing.ts has 0 overlaps
    expect((await runB.workspace.readFile({ path: 'src/auth.ts' })).ok).toBe(true);
    expect((await runB.workspace.writeFile({ path: 'src/auth.ts', content: 'export const AUTH = 3;\n' })).ok).toBe(true);

    const sharedOverview = await runtime.getOverview(repo);
    expect(sharedOverview.ok).toBe(true);
    expect(sharedOverview.overview!.overlaps).toHaveLength(1);
    const authOverlap = sharedOverview.overview!.overlaps[0]!;
    expect(authOverlap.relPath).toBe('src/auth.ts');
    expect(authOverlap.severity).toBe('warning');
    expect(authOverlap.holders.map((h) => `${h.kind}:${h.id}`).sort()).toEqual([
      'lease:run-disjoint-billing',
      'lease:run-solo-auth',
    ]);
    expect(authOverlap.holders.some((h) => h.kind === 'main')).toBe(false);

    runA.release();
    runB.release();
  });

  it('reports critical overlap for active main-tree lease + worktree and preserves main + worktree for unattributed edits', async () => {
    const repo = initAuthBillingRepo();
    const dataDir = makeTempDir('osmat-radar-wt-lease-data-');
    const worktreesRoot = makeTempDir('osmat-radar-wt-lease-slots-');
    const baseWs = new NodeWorkspaceOperations(repo);
    const runtime = new CollabRuntime({ workspace: baseWs, dataDir, worktreesRoot });
    closables.push(runtime);

    // Active main-tree scoped_shared lease edits src/auth.ts
    const mainRun = runtime.prepareRunWorkspace({
      runId: 'run-main-auth',
      sessionId: 'sess-main-auth',
      workspaceRoot: repo,
      baseWorkspace: baseWs,
      agentLabel: 'Osmat',
      taskTitle: 'Main auth edit',
    });
    expect(mainRun.ok).toBe(true);
    expect((await mainRun.workspace.readFile({ path: 'src/auth.ts' })).ok).toBe(true);
    expect((await mainRun.workspace.writeFile({ path: 'src/auth.ts', content: 'export const AUTH = 10;\n' })).ok).toBe(true);

    // Unattributed manual edit in main working tree on src/billing.ts
    writeFileSync(join(repo, 'src', 'billing.ts'), 'export const BILLING = 99;\n', 'utf8');

    // Isolated worktree slot edits both src/auth.ts and src/billing.ts
    const slot = (await runtime.slots.createSlot({ repoPath: repo, taskTitle: 'Isolated Slot' })).slot!;
    writeFileSync(join(slot.worktreePath, 'src', 'auth.ts'), 'export const AUTH = 20;\n', 'utf8');
    writeFileSync(join(slot.worktreePath, 'src', 'billing.ts'), 'export const BILLING = 20;\n', 'utf8');

    const radar = await runtime.slots.scanOverlapRadar(repo);
    expect(radar.overlaps).toHaveLength(2);

    const authAlert = radar.overlaps.find((o) => o.relPath === 'src/auth.ts')!;
    expect(authAlert.severity).toBe('critical');
    expect(authAlert.holders.map((h) => `${h.kind}:${h.id}`).sort()).toEqual([
      'lease:run-main-auth',
      `worktree:${slot.slotId}`,
    ]);

    const billingAlert = radar.overlaps.find((o) => o.relPath === 'src/billing.ts')!;
    expect(billingAlert.severity).toBe('critical');
    expect(billingAlert.holders.map((h) => `${h.kind}:${h.id}`).sort()).toEqual([
      'main:main',
      `worktree:${slot.slotId}`,
    ]);

    mainRun.release();
  });

  it('scopes ledger matching to main tree or legacy empty workspacePath and deduplicates repeated lease edits', () => {
    const repo = initAuthBillingRepo();
    const otherTree = makeTempDir('osmat-radar-other-tree-');
    const now = new Date().toISOString();
    const lease = {
      leaseId: 'lease-1',
      runId: 'run-1',
      repoKey: 'repo-1',
      workspacePath: repo,
      mode: 'scoped_shared' as const,
      agentLabel: 'Osmat',
      taskTitle: 'Main task',
      intentSummary: 'Edit auth',
      writeScope: { allowGlobs: ['**'] },
      createdAt: now,
      updatedAt: now,
      expiresAt: now,
    };

    const slotOther = {
      slotId: 'slot-other',
      repoKey: 'repo-1',
      mainRepoPath: repo,
      worktreePath: otherTree,
      branchName: 'osmat/slot/other',
      baseBranch: 'main',
      taskTitle: 'Other slot',
      intentSummary: 'Edit other',
      status: 'active' as const,
      portOffset: 0,
      linkedNodeModules: false,
      copiedIncludes: [],
      changedFiles: ['src/other.ts'],
      additions: 1,
      deletions: 0,
      createdAt: now,
      updatedAt: now,
    };

    const alerts = buildOverlapConflictAlerts({
      repoRoot: repo,
      baseBranch: 'main',
      mainDirtyFiles: ['src/auth.ts', 'src/legacy.ts', 'src/other.ts'],
      activeSlots: [slotOther],
      activeSharedLeases: [lease],
      recentChanges: [
        // Duplicate edits by the same run on main tree -> deduplicated to 1 holder, no self-conflict
        { id: 'c1', repoKey: 'repo-1', workspacePath: repo, relPath: 'src/auth.ts', prevHash: 'a', nextHash: 'b', authorRunId: 'run-1', authorLabel: 'Osmat', taskTitle: 'Main task', intentSummary: 'Edit 1', additions: 1, deletions: 0, createdAt: now },
        { id: 'c2', repoKey: 'repo-1', workspacePath: repo, relPath: 'src/auth.ts', prevHash: 'b', nextHash: 'c', authorRunId: 'run-1', authorLabel: 'Osmat', taskTitle: 'Main task', intentSummary: 'Edit 2', additions: 1, deletions: 0, createdAt: now },
        // Legacy empty workspacePath row -> attributed to main tree, no self-conflict
        { id: 'c3', repoKey: 'repo-1', workspacePath: '', relPath: 'src/legacy.ts', prevHash: 'a', nextHash: 'b', authorRunId: 'run-1', authorLabel: 'Osmat', taskTitle: 'Main task', intentSummary: 'Legacy edit', additions: 1, deletions: 0, createdAt: now },
        // Change recorded on a different workspacePath -> ignored for main-tree attribution, so main+worktree still collides on src/other.ts
        { id: 'c4', repoKey: 'repo-1', workspacePath: otherTree, relPath: 'src/other.ts', prevHash: 'a', nextHash: 'b', authorRunId: 'run-1', authorLabel: 'Osmat', taskTitle: 'Main task', intentSummary: 'Other tree edit', additions: 1, deletions: 0, createdAt: now },
      ],
    });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.relPath).toBe('src/other.ts');
    expect(alerts[0]!.severity).toBe('critical');
    expect(alerts[0]!.holders.map((h) => `${h.kind}:${h.id}`).sort()).toEqual([
      'main:main',
      'worktree:slot-other',
    ]);
  });
});
