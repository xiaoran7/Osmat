/**
 * Cross-worktree Intent-CAS scoping, path lock isolation, external HTTP arbiter scoping,
 * legacy SQLite migration, and cross-worktree visibility tests (`arbiter-workspace-scoping.test.ts`).
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { tryLoadNodeSqlite } from '../src/product-sqlite-schema.js';
import {
  ArbiterWorkspaceOps,
  RepoArbiter,
  normalizeWorkspacePath,
  resolveCanonicalRepoIdentity,
} from '../src/repo-arbiter.js';
import { collectConflictIntents } from '../src/worktree-git-helpers.js';
import { WorktreeSlotManager } from '../src/worktree-slot-manager.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tempDirs: string[] = [];
const activeServers: OsmatServerHandle[] = [];
const activeClosables: Array<{ close: () => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(): string {
  const repo = makeTempDir('osmat-ws-scope-git-');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Tanner']);
  git(['config', 'user.email', 'tanner@osmat.local']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), '{"name":"ws-scope-demo","version":"1.0.0"}\n', 'utf8');
  writeFileSync(join(repo, 'src', 'auth.ts'), 'export function login() {\n  return "v1";\n}\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'chore: init']);
  return repo;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.shutdown();
  }
  while (activeClosables.length > 0) {
    try { activeClosables.pop()!.close(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Intent-CAS workspacePath scoping across isolated worktrees and shared trees', () => {
  it('allows two isolated_worktree slots to edit the same relative path without prior readFile', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-ws-scope-data-');
    const worktreesRoot = makeTempDir('osmat-ws-scope-wt-');
    const arbiter = new RepoArbiter(dataDir);
    const slots = new WorktreeSlotManager({ dataDir, worktreesRoot, arbiter });
    activeClosables.push(slots, arbiter);

    const slotA = await slots.createSlot({ repoPath: repo, taskTitle: 'Slot A auth', intentSummary: 'Refactor login A' });
    const slotB = await slots.createSlot({ repoPath: repo, taskTitle: 'Slot B auth', intentSummary: 'Refactor login B' });
    expect(slotA.ok && slotB.ok).toBe(true);

    const wtA = slotA.slot!.worktreePath;
    const wtB = slotB.slot!.worktreePath;
    const idMain = resolveCanonicalRepoIdentity(repo);
    const idA = resolveCanonicalRepoIdentity(wtA);
    const idB = resolveCanonicalRepoIdentity(wtB);
    expect(idA.repoKey).toBe(idMain.repoKey);
    expect(idB.repoKey).toBe(idMain.repoKey);

    expect(
      arbiter.acquireLease({
        runId: 'run-slot-a',
        repoKey: idA.repoKey,
        workspacePath: wtA,
        slotId: slotA.slot!.slotId,
        mode: 'isolated_worktree',
        agentLabel: 'Agent-A',
        taskTitle: 'Slot A auth',
        intentSummary: 'Refactor login A',
      }).ok,
    ).toBe(true);
    expect(
      arbiter.acquireLease({
        runId: 'run-slot-b',
        repoKey: idB.repoKey,
        workspacePath: wtB,
        slotId: slotB.slot!.slotId,
        mode: 'isolated_worktree',
        agentLabel: 'Agent-B',
        taskTitle: 'Slot B auth',
        intentSummary: 'Refactor login B',
      }).ok,
    ).toBe(true);

    const opsA = new ArbiterWorkspaceOps(new NodeWorkspaceOperations(wtA, { dataDir }), {
      arbiter,
      runId: 'run-slot-a',
      repoKey: idA.repoKey,
    });
    const opsB = new ArbiterWorkspaceOps(new NodeWorkspaceOperations(wtB, { dataDir }), {
      arbiter,
      runId: 'run-slot-b',
      repoKey: idB.repoKey,
    });

    const editA = await opsA.editFile({ path: 'src/auth.ts', oldText: 'return "v1";', newText: 'return "slot-a";' });
    const editB = await opsB.editFile({ path: 'src/auth.ts', oldText: 'return "v1";', newText: 'return "slot-b";' });
    expect(editA.ok).toBe(true);
    expect(editB.ok).toBe(true);
    expect(readFileSync(join(wtA, 'src', 'auth.ts'), 'utf8')).toContain('slot-a');
    expect(readFileSync(join(wtB, 'src', 'auth.ts'), 'utf8')).toContain('slot-b');

    // Repo-wide listRecentChanges retains cross-worktree visibility with normalized workspacePath
    const allChanges = arbiter.listRecentChanges(idMain.repoKey, 'src/auth.ts', 10);
    expect(allChanges).toHaveLength(2);
    expect(new Set(allChanges.map((e) => e.workspacePath))).toEqual(
      new Set([normalizeWorkspacePath(wtA), normalizeWorkspacePath(wtB)]),
    );

    // collectConflictIntents and scanOverlapRadar still surface cross-worktree intent & overlap
    const intents = collectConflictIntents(
      ['src/auth.ts'],
      { repoKey: idMain.repoKey, agentId: 'Agent-B', taskTitle: 'Slot B auth', intentSummary: 'Refactor login B' },
      arbiter,
    );
    expect(intents[0]?.summaries.some((s) => s.includes('Refactor login A'))).toBe(true);
    expect(intents[0]?.summaries.some((s) => s.includes('Refactor login B'))).toBe(true);

    const radar = await slots.scanOverlapRadar(repo);
    const authOverlap = radar.overlaps.find((o) => o.relPath === 'src/auth.ts');
    expect(authOverlap).toBeDefined();
    expect(authOverlap!.holders.length).toBeGreaterThanOrEqual(2);
  });

  it('does not deadlock Slot B or main checkout when Slot A creates and deletes a file with an active lease', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-ws-del-data-');
    const worktreesRoot = makeTempDir('osmat-ws-del-wt-');
    const arbiter = new RepoArbiter(dataDir);
    const slots = new WorktreeSlotManager({ dataDir, worktreesRoot, arbiter });
    activeClosables.push(slots, arbiter);

    const slotA = await slots.createSlot({ repoPath: repo, taskTitle: 'Slot A delete', intentSummary: 'Remove obsolete' });
    const slotB = await slots.createSlot({ repoPath: repo, taskTitle: 'Slot B create', intentSummary: 'Create obsolete' });
    expect(slotA.ok && slotB.ok).toBe(true);

    const wtA = slotA.slot!.worktreePath;
    const wtB = slotB.slot!.worktreePath;
    const { repoKey } = resolveCanonicalRepoIdentity(repo);

    arbiter.acquireLease({
      runId: 'run-del-a',
      repoKey,
      workspacePath: wtA,
      slotId: slotA.slot!.slotId,
      mode: 'isolated_worktree',
      agentLabel: 'Agent-A',
      taskTitle: 'Slot A delete',
      intentSummary: 'Remove obsolete',
    });
    arbiter.acquireLease({
      runId: 'run-del-b',
      repoKey,
      workspacePath: wtB,
      slotId: slotB.slot!.slotId,
      mode: 'isolated_worktree',
      agentLabel: 'Agent-B',
      taskTitle: 'Slot B create',
      intentSummary: 'Create obsolete',
    });
    arbiter.acquireLease({
      runId: 'run-main',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'Main-Agent',
      taskTitle: 'Main create',
      intentSummary: 'Create obsolete on main',
      writeScope: { allowGlobs: ['src/**'] },
      force: true,
    });

    const opsA = new ArbiterWorkspaceOps(new NodeWorkspaceOperations(wtA, { dataDir }), { arbiter, runId: 'run-del-a', repoKey });
    const opsB = new ArbiterWorkspaceOps(new NodeWorkspaceOperations(wtB, { dataDir }), { arbiter, runId: 'run-del-b', repoKey });
    const opsMain = new ArbiterWorkspaceOps(new NodeWorkspaceOperations(repo, { dataDir }), { arbiter, runId: 'run-main', repoKey });

    expect((await opsA.writeFile({ path: 'src/obsolete.ts', content: 'export const x = 1;\n' })).ok).toBe(true);
    expect((await opsA.deleteFile({ path: 'src/obsolete.ts' })).ok).toBe(true);

    // Slot B and main checkout can immediately create src/obsolete.ts without STALE_READ_CONFLICT
    const createB = await opsB.writeFile({ path: 'src/obsolete.ts', content: 'export const b = 2;\n' });
    const createMain = await opsMain.writeFile({ path: 'src/obsolete.ts', content: 'export const main = 3;\n' });
    expect(createB.ok).toBe(true);
    expect(createMain.ok).toBe(true);
  });

  it('still blocks stale reads, unread sibling writes, and active deletions on the same working tree', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-ws-same-data-');
    const arbiter = new RepoArbiter(dataDir);
    activeClosables.push(arbiter);
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const sharedInner = new NodeWorkspaceOperations(repo, { dataDir });

    arbiter.acquireLease({
      runId: 'same-a',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'Agent-A',
      taskTitle: 'Edit & delete on main',
      intentSummary: 'Keep auth v2 and remove temp',
      writeScope: { allowGlobs: ['src/**'] },
      force: true,
    });
    arbiter.acquireLease({
      runId: 'same-b',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'Agent-B',
      taskTitle: 'Concurrent edit on main',
      intentSummary: 'Touch auth and temp',
      writeScope: { allowGlobs: ['src/**'] },
      force: true,
    });

    const opsA = new ArbiterWorkspaceOps(sharedInner, { arbiter, runId: 'same-a', repoKey });
    const opsB = new ArbiterWorkspaceOps(sharedInner, { arbiter, runId: 'same-b', repoKey });

    // 1) Unread sibling write on same tree -> STALE_READ_CONFLICT with teammate intent
    expect((await opsA.editFile({ path: 'src/auth.ts', oldText: 'return "v1";', newText: 'return "v2";' })).ok).toBe(true);
    const unreadB = await opsB.writeFile({ path: 'src/auth.ts', content: 'export const overwrite = true;\n' });
    expect(unreadB.ok).toBe(false);
    expect(unreadB.error).toContain('STALE_READ_CONFLICT');
    expect(unreadB.error).toContain('Keep auth v2 and remove temp');

    // 2) Stale read on same tree -> STALE_READ_CONFLICT
    expect((await opsB.readFile({ path: 'src/auth.ts' })).ok).toBe(true);
    expect((await opsA.editFile({ path: 'src/auth.ts', oldText: 'return "v2";', newText: 'return "v3";' })).ok).toBe(true);
    const staleB = await opsB.writeFile({ path: 'src/auth.ts', content: 'export const stale = true;\n' });
    expect(staleB.ok).toBe(false);
    expect(staleB.error).toContain('STALE_READ_CONFLICT');

    // 3) Active deleter on same tree -> blocks unread recreation
    expect((await opsA.writeFile({ path: 'src/temp.ts', content: 'export const t = 1;\n' })).ok).toBe(true);
    expect((await opsA.deleteFile({ path: 'src/temp.ts' })).ok).toBe(true);
    const recreateB = await opsB.writeFile({ path: 'src/temp.ts', content: 'export const resurrected = 1;\n' });
    expect(recreateB.ok).toBe(false);
    expect(recreateB.error).toContain('STALE_READ_CONFLICT');
  });

  it('scopes external /v1/arbiter/check and /v1/arbiter/record by workspacePath without requiring leases', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-ws-http-data-');
    const worktreesRoot = makeTempDir('osmat-ws-http-wt-');

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: repo,
      dataDir,
      worktreesRoot,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const createSlotRes = await fetch(`${url}/v1/collab/slots`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspacePath: repo, taskTitle: 'External Hook Slot', linkNodeModules: false }),
    });
    const slotJson = (await createSlotRes.json()) as { ok: boolean; slot: { worktreePath: string } };
    expect(createSlotRes.status).toBe(200);
    const wtPath = slotJson.slot.worktreePath;

    // External CLI records a change on main checkout without holding a lease
    const recMain = await fetch(`${url}/v1/arbiter/record`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspacePath: repo,
        authorRunId: 'ext-main-1',
        relPath: 'src/auth.ts',
        prevHash: 'old-hash',
        nextHash: 'main-hash-1',
        intentSummary: 'External CLI edit on main',
      }),
    });
    expect(recMain.status).toBe(200);
    const recJson = (await recMain.json()) as { ok: boolean; entry: { workspacePath?: string } };
    expect(recJson.entry.workspacePath).toBe(normalizeWorkspacePath(repo));

    // Another external CLI checking on the worktree slot is NOT blocked
    const checkWt = await fetch(`${url}/v1/arbiter/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspacePath: wtPath,
        runId: 'ext-wt-1',
        relPath: 'src/auth.ts',
      }),
    });
    expect(checkWt.status).toBe(200);
    expect(((await checkWt.json()) as { allowed: boolean }).allowed).toBe(true);

    // Another external CLI checking on the SAME main checkout IS blocked by unread sibling edit
    const checkMain = await fetch(`${url}/v1/arbiter/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspacePath: repo,
        runId: 'ext-main-2',
        relPath: 'src/auth.ts',
      }),
    });
    expect(checkMain.status).toBe(409);
    const checkMainJson = (await checkMain.json()) as { allowed: boolean; code: string };
    expect(checkMainJson.allowed).toBe(false);
    expect(checkMainJson.code).toBe('STALE_READ_CONFLICT');

    // GET /v1/collab/overview retains repo-wide recentChanges
    const ovRes = await fetch(`${url}/v1/collab/overview?workspacePath=${encodeURIComponent(wtPath)}`);
    expect(ovRes.status).toBe(200);
    const ovJson = (await ovRes.json()) as { ok: boolean; overview: { recentChanges: Array<{ authorRunId: string }> } };
    expect(ovJson.overview.recentChanges.some((c) => c.authorRunId === 'ext-main-1')).toBe(true);
  });

  it('migrates legacy osmat-collab.db missing workspace_path idempotently on startup', () => {
    const dataDir = makeTempDir('osmat-ws-legacy-db-');
    const dbPath = join(dataDir, 'osmat-collab.db');
    const sqlite = tryLoadNodeSqlite();
    expect(sqlite).not.toBeNull();

    const legacyDb = new sqlite!.DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE run_read_snapshots (
        run_id TEXT NOT NULL,
        repo_key TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        read_hash TEXT NOT NULL,
        read_at TEXT NOT NULL,
        PRIMARY KEY (run_id, repo_key, rel_path)
      );
      INSERT INTO run_read_snapshots (run_id, repo_key, rel_path, read_hash, read_at)
      VALUES ('legacy-run', 'repo-legacy', 'src/auth.ts', 'legacy-read-hash', '2026-01-01T00:00:00.000Z');
      CREATE TABLE file_change_ledger (
        id TEXT PRIMARY KEY,
        repo_key TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        next_hash TEXT NOT NULL,
        author_run_id TEXT NOT NULL,
        author_label TEXT NOT NULL,
        task_title TEXT NOT NULL,
        intent_summary TEXT NOT NULL,
        additions INTEGER NOT NULL DEFAULT 0,
        deletions INTEGER NOT NULL DEFAULT 0,
        changed_summary TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_change_ledger_lookup ON file_change_ledger(repo_key, rel_path, created_at DESC);
      INSERT INTO file_change_ledger (
        id, repo_key, rel_path, prev_hash, next_hash, author_run_id,
        author_label, task_title, intent_summary, additions, deletions, changed_summary, created_at
      ) VALUES (
        'chg_legacy_1', 'repo-legacy', 'src/auth.ts', 'h0', 'h1', 'legacy-run',
        'LegacyAgent', 'Legacy Task', 'Legacy intent', 1, 0, NULL, '2026-01-01T00:00:00.000Z'
      );
    `);
    legacyDb.close();

    // First startup migrates ledger column + index and rebuilds run_read_snapshots PK
    const arbiter1 = new RepoArbiter(dataDir);
    activeClosables.push(arbiter1);
    const legacyEntries = arbiter1.listRecentChanges('repo-legacy', 'src/auth.ts');
    expect(legacyEntries).toHaveLength(1);
    expect(legacyEntries[0]?.workspacePath).toBeUndefined();
    expect(arbiter1.getReadSnapshot('legacy-run', 'repo-legacy', 'src/auth.ts', '')).toBe('legacy-read-hash');

    const wsDir = makeTempDir('osmat-ws-legacy-wt-');
    const wsDirB = makeTempDir('osmat-ws-legacy-wt-b-');
    arbiter1.recordReadSnapshot({
      runId: 'shared-run',
      repoKey: 'repo-legacy',
      workspacePath: wsDir,
      relPath: 'src/auth.ts',
      readHash: 'hash-a',
    });
    arbiter1.recordReadSnapshot({
      runId: 'shared-run',
      repoKey: 'repo-legacy',
      workspacePath: wsDirB,
      relPath: 'src/auth.ts',
      readHash: 'hash-b',
    });
    expect(arbiter1.getReadSnapshot('shared-run', 'repo-legacy', 'src/auth.ts', wsDir)).toBe('hash-a');
    expect(arbiter1.getReadSnapshot('shared-run', 'repo-legacy', 'src/auth.ts', wsDirB)).toBe('hash-b');

    const inserted = arbiter1.recordFileChange({
      repoKey: 'repo-legacy',
      workspacePath: wsDir,
      relPath: 'src/auth.ts',
      prevHash: 'h1',
      nextHash: 'h2',
      authorRunId: 'new-run',
      intentSummary: 'Migrated write',
    });
    expect(inserted.workspacePath).toBe(normalizeWorkspacePath(wsDir));
    arbiter1.close();

    // Second startup is idempotent and preserves both legacy and migrated rows
    const arbiter2 = new RepoArbiter(dataDir);
    activeClosables.push(arbiter2);
    expect(arbiter2.listRecentChanges('repo-legacy', 'src/auth.ts')).toHaveLength(2);
    expect(arbiter2.listRecentChanges('repo-legacy', 'src/auth.ts', 10, wsDir)).toHaveLength(1);
    expect(arbiter2.getReadSnapshot('legacy-run', 'repo-legacy', 'src/auth.ts', '')).toBe('legacy-read-hash');
    expect(arbiter2.getReadSnapshot('shared-run', 'repo-legacy', 'src/auth.ts', wsDir)).toBe('hash-a');
    expect(arbiter2.getReadSnapshot('shared-run', 'repo-legacy', 'src/auth.ts', wsDirB)).toBe('hash-b');
  });

  it('scopes withRepoPathLock by normalized workspacePath without cross-worktree serialization', async () => {
    const arbiter = new RepoArbiter(null);
    activeClosables.push(arbiter);
    const wsA = makeTempDir('osmat-lock-a-');
    const wsB = makeTempDir('osmat-lock-b-');

    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    let bCompletedWhileAHeld = false;

    const taskA = arbiter.withRepoPathLock('repo-1', 'src/auth.ts', async () => {
      await gateA;
      return 'A';
    }, wsA);

    const taskB = arbiter.withRepoPathLock('repo-1', 'src/auth.ts', async () => {
      bCompletedWhileAHeld = true;
      return 'B';
    }, wsB);

    await expect(taskB).resolves.toBe('B');
    expect(bCompletedWhileAHeld).toBe(true);
    releaseA();
    await expect(taskA).resolves.toBe('A');

    // Same workspacePath still serializes
    const order: string[] = [];
    let releaseFirst!: () => void;
    const gateFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const first = arbiter.withRepoPathLock('repo-1', 'src/auth.ts', async () => {
      order.push('first-start');
      await gateFirst;
      order.push('first-end');
    }, wsA);
    const second = arbiter.withRepoPathLock('repo-1', 'src/auth.ts', async () => {
      order.push('second');
    }, wsA);
    await Promise.resolve();
    expect(order).toEqual(['first-start']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['first-start', 'first-end', 'second']);
  });

  it('isolates /v1/arbiter/read snapshots across worktrees when the same runId reads alternately', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-ws-read-snap-data-');
    const worktreesRoot = makeTempDir('osmat-ws-read-snap-wt-');

    const srv = createOsmatServer({
      port: 0,
      workspaceDir: repo,
      dataDir,
      worktreesRoot,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const createSlotRes = await fetch(`${url}/v1/collab/slots`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspacePath: repo, taskTitle: 'Alt Read Slot', linkNodeModules: false }),
    });
    expect(createSlotRes.status).toBe(200);
    const slotJson = (await createSlotRes.json()) as { ok: boolean; slot: { worktreePath: string } };
    const wtPath = slotJson.slot.worktreePath;

    // Give main checkout (A) and worktree (B) distinct contents for the same relative path
    writeFileSync(join(repo, 'src', 'auth.ts'), 'export function login() { return "content-A"; }\n', 'utf8');
    writeFileSync(join(wtPath, 'src', 'auth.ts'), 'export function login() { return "content-B"; }\n', 'utf8');

    const runId = 'ext-shared-run';
    // Read A, then read B with the same runId
    const readA = await fetch(`${url}/v1/arbiter/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspacePath: repo, runId, relPath: 'src/auth.ts' }),
    });
    expect(readA.status).toBe(200);
    const readAJson = (await readA.json()) as { ok: boolean; readHash: string };

    const readB = await fetch(`${url}/v1/arbiter/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspacePath: wtPath, runId, relPath: 'src/auth.ts' }),
    });
    expect(readB.status).toBe(200);
    const readBJson = (await readB.json()) as { ok: boolean; readHash: string };
    expect(readAJson.readHash).not.toBe(readBJson.readHash);

    // Returning to A must NOT fail with STALE_READ_CONFLICT (snapshot A was not overwritten by B)
    const checkA = await fetch(`${url}/v1/arbiter/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspacePath: repo, runId, relPath: 'src/auth.ts' }),
    });
    expect(checkA.status).toBe(200);
    expect(((await checkA.json()) as { allowed: boolean }).allowed).toBe(true);

    // Checking B also succeeds
    const checkB = await fetch(`${url}/v1/arbiter/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspacePath: wtPath, runId, relPath: 'src/auth.ts' }),
    });
    expect(checkB.status).toBe(200);
    expect(((await checkB.json()) as { allowed: boolean }).allowed).toBe(true);

    // Modifying A on disk invalidates A's snapshot while leaving B valid
    writeFileSync(join(repo, 'src', 'auth.ts'), 'export function login() { return "content-A-mutated"; }\n', 'utf8');
    const checkAStale = await fetch(`${url}/v1/arbiter/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspacePath: repo, runId, relPath: 'src/auth.ts' }),
    });
    expect(checkAStale.status).toBe(409);
    expect(((await checkAStale.json()) as { code: string }).code).toBe('STALE_READ_CONFLICT');

    const checkBStillOk = await fetch(`${url}/v1/arbiter/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspacePath: wtPath, runId, relPath: 'src/auth.ts' }),
    });
    expect(checkBStillOk.status).toBe(200);
    expect(((await checkBStillOk.json()) as { allowed: boolean }).allowed).toBe(true);
  });
});

describe('Session-scoped CAS continuity and single-file Git dirty guard', () => {
  it('allows same-session Turn 2 edits on unchanged disk and blocks when a human edits between turns', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-sess-cas-');
    const arbiter = new RepoArbiter(dataDir);
    activeClosables.push(arbiter);
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const sharedInner = new NodeWorkspaceOperations(repo, { dataDir });

    arbiter.acquireLease({
      runId: 'turn-1',
      sessionId: 'sess-alpha',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'Agent-A',
      taskTitle: 'Turn 1 auth',
      intentSummary: 'Update login to v2',
      writeScope: { allowGlobs: ['src/**'] },
      force: true,
    });
    const ops1 = new ArbiterWorkspaceOps(sharedInner, { arbiter, runId: 'turn-1', sessionId: 'sess-alpha', repoKey });
    expect((await ops1.readFile({ path: 'src/auth.ts' })).ok).toBe(true);
    expect((await ops1.editFile({ path: 'src/auth.ts', oldText: 'return "v1";', newText: 'return "v2";' })).ok).toBe(true);
    arbiter.releaseLease('turn-1');

    // Turn 2 under same sessionId succeeds without re-reading because disk matches Turn 1 nextHash
    arbiter.acquireLease({
      runId: 'turn-2',
      sessionId: 'sess-alpha',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'Agent-A',
      taskTitle: 'Turn 2 auth',
      writeScope: { allowGlobs: ['src/**'] },
      force: true,
    });
    const ops2 = new ArbiterWorkspaceOps(sharedInner, { arbiter, runId: 'turn-2', sessionId: 'sess-alpha', repoKey });
    const edit2 = await ops2.editFile({ path: 'src/auth.ts', oldText: 'return "v2";', newText: 'return "v3";' });
    expect(edit2.ok).toBe(true);
    expect(readFileSync(join(repo, 'src', 'auth.ts'), 'utf8')).toContain('return "v3";');
    arbiter.releaseLease('turn-2');

    // Human edits file on disk between Turn 2 and Turn 3 -> Turn 3 MUST block with STALE_READ_CONFLICT
    writeFileSync(join(repo, 'src', 'auth.ts'), 'export function login() {\n  // human edit\n  return "v3-human";\n}\n', 'utf8');
    arbiter.acquireLease({
      runId: 'turn-3',
      sessionId: 'sess-alpha',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'Agent-A',
      taskTitle: 'Turn 3 auth',
      writeScope: { allowGlobs: ['src/**'] },
      force: true,
    });
    const ops3 = new ArbiterWorkspaceOps(sharedInner, { arbiter, runId: 'turn-3', sessionId: 'sess-alpha', repoKey });
    const blocked3 = await ops3.writeFile({ path: 'src/auth.ts', content: 'export function login() { return "clobber"; }\n' });
    expect(blocked3.ok).toBe(false);
    expect(blocked3.error).toContain('STALE_READ_CONFLICT');
    expect(readFileSync(join(repo, 'src', 'auth.ts'), 'utf8')).toContain('v3-human');
  });

  it('still blocks cross-session and missing-sessionId writes with teammate intent preserved', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-sess-cross-');
    const arbiter = new RepoArbiter(dataDir);
    activeClosables.push(arbiter);
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const sharedInner = new NodeWorkspaceOperations(repo, { dataDir });

    arbiter.acquireLease({
      runId: 'run-s1',
      sessionId: 'sess-1',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'Agent-1',
      taskTitle: 'Session 1 auth',
      intentSummary: 'Preserve session 1 refresh token',
      writeScope: { allowGlobs: ['src/**'] },
      force: true,
    });
    const ops1 = new ArbiterWorkspaceOps(sharedInner, { arbiter, runId: 'run-s1', sessionId: 'sess-1', repoKey });
    await ops1.readFile({ path: 'src/auth.ts' });
    expect((await ops1.editFile({ path: 'src/auth.ts', oldText: 'return "v1";', newText: 'return "s1";' })).ok).toBe(true);
    arbiter.releaseLease('run-s1');

    // Different sessionId -> blocked with Session 1 intent
    const ops2 = new ArbiterWorkspaceOps(sharedInner, { arbiter, runId: 'run-s2', sessionId: 'sess-2', repoKey });
    const crossBlock = await ops2.writeFile({ path: 'src/auth.ts', content: 'export const x = 2;\n' });
    expect(crossBlock.ok).toBe(false);
    expect(crossBlock.error).toContain('STALE_READ_CONFLICT');
    expect(crossBlock.error).toContain('Preserve session 1 refresh token');

    // Missing sessionId -> falls back strictly to authorRunId and blocks
    const opsNoSess = new ArbiterWorkspaceOps(sharedInner, { arbiter, runId: 'run-ext', repoKey });
    const noSessBlock = await opsNoSess.writeFile({ path: 'src/auth.ts', content: 'export const x = 3;\n' });
    expect(noSessBlock.ok).toBe(false);
    expect(noSessBlock.error).toContain('STALE_READ_CONFLICT');
  });

  it('blocks unread ArbiterWorkspaceOps writes on dirty tracked user files and allows after readFile', async () => {
    const repo = initGitRepo();
    const dataDir = makeTempDir('osmat-dirty-ops-');
    const arbiter = new RepoArbiter(dataDir);
    activeClosables.push(arbiter);
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const sharedInner = new NodeWorkspaceOperations(repo, { dataDir });

    // Human edits tracked file without committing
    writeFileSync(join(repo, 'src', 'auth.ts'), 'export function login() {\n  // local WIP\n  return "human";\n}\n', 'utf8');
    const ops = new ArbiterWorkspaceOps(sharedInner, { arbiter, runId: 'run-dirty', sessionId: 'sess-dirty', repoKey });
    const blocked = await ops.writeFile({ path: 'src/auth.ts', content: 'export function login() { return "agent"; }\n' });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('STALE_READ_CONFLICT');
    expect(blocked.error).toContain('read_file');
    expect(readFileSync(join(repo, 'src', 'auth.ts'), 'utf8')).toContain('local WIP');

    // After reading the dirty file, edit succeeds while preserving human changes
    expect((await ops.readFile({ path: 'src/auth.ts' })).ok).toBe(true);
    const merged = await ops.editFile({ path: 'src/auth.ts', oldText: 'return "human";', newText: 'return "human+agent";' });
    expect(merged.ok).toBe(true);
    expect(readFileSync(join(repo, 'src', 'auth.ts'), 'utf8')).toContain('human+agent');
  });

  it('migrates legacy osmat-collab.db missing author_session_id idempotently across restarts', () => {
    const dataDir = makeTempDir('osmat-legacy-sess-db-');
    const dbPath = join(dataDir, 'osmat-collab.db');
    const sqlite = tryLoadNodeSqlite();
    expect(sqlite).not.toBeNull();
    const legacyDb = new sqlite!.DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE file_change_ledger (
        id TEXT PRIMARY KEY,
        repo_key TEXT NOT NULL,
        workspace_path TEXT NOT NULL DEFAULT '',
        rel_path TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        next_hash TEXT NOT NULL,
        author_run_id TEXT NOT NULL,
        author_label TEXT NOT NULL,
        task_title TEXT NOT NULL,
        intent_summary TEXT NOT NULL,
        additions INTEGER NOT NULL DEFAULT 0,
        deletions INTEGER NOT NULL DEFAULT 0,
        changed_summary TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO file_change_ledger (
        id, repo_key, workspace_path, rel_path, prev_hash, next_hash, author_run_id,
        author_label, task_title, intent_summary, additions, deletions, changed_summary, created_at
      ) VALUES (
        'chg_old_1', 'repo-old', '', 'src/auth.ts', 'h0', 'h1', 'old-run',
        'OldAgent', 'Old Task', 'Old intent', 1, 0, NULL, '2026-01-01T00:00:00.000Z'
      );
    `);
    legacyDb.close();

    const arbiter1 = new RepoArbiter(dataDir);
    activeClosables.push(arbiter1);
    const rec = arbiter1.recordFileChange({
      repoKey: 'repo-old',
      relPath: 'src/auth.ts',
      prevHash: 'h1',
      nextHash: 'h2',
      authorRunId: 'new-run',
      authorSessionId: 'sess-migrated',
      intentSummary: 'Migrated session edit',
    });
    expect(rec.authorSessionId).toBe('sess-migrated');
    arbiter1.close();

    // Reopen idempotently and verify both legacy and migrated rows
    const arbiter2 = new RepoArbiter(dataDir);
    activeClosables.push(arbiter2);
    const rows = arbiter2.listRecentChanges('repo-old', 'src/auth.ts', 10);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.authorSessionId).toBe('sess-migrated');
    expect(rows[1]?.authorSessionId).toBeUndefined();
  });

  it('skips Git dirty guard cleanly for non-Git directories and clean isolated worktrees', async () => {
    const plainDir = makeTempDir('osmat-non-git-');
    mkdirSync(join(plainDir, 'src'), { recursive: true });
    writeFileSync(join(plainDir, 'src', 'note.ts'), 'export const N = 1;\n', 'utf8');
    const dataDir = makeTempDir('osmat-non-git-data-');
    const arbiter = new RepoArbiter(dataDir);
    activeClosables.push(arbiter);
    const { repoKey, isGitRepo } = resolveCanonicalRepoIdentity(plainDir);
    expect(isGitRepo).toBe(false);

    const plainOps = new ArbiterWorkspaceOps(new NodeWorkspaceOperations(plainDir, { dataDir }), {
      arbiter,
      runId: 'plain-run',
      sessionId: 'plain-sess',
      repoKey,
    });
    expect((await plainOps.writeFile({ path: 'src/note.ts', content: 'export const N = 2;\n' })).ok).toBe(true);
    expect(readFileSync(join(plainDir, 'src', 'note.ts'), 'utf8')).toContain('N = 2');
  });

  it('blocks unread writes on dirty tracked paths with glob characters like [id] via --literal-pathspecs', async () => {
    const repo = initGitRepo();
    const git = (args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
    mkdirSync(join(repo, 'app', '[id]'), { recursive: true });
    const routeFile = join(repo, 'app', '[id]', 'page.tsx');
    writeFileSync(routeFile, 'export default function Page() { return "v1"; }\n', 'utf8');
    git(['--literal-pathspecs', 'add', '--', 'app/[id]/page.tsx']);
    git(['commit', '-m', 'feat: add dynamic route']);
    writeFileSync(routeFile, 'export default function Page() { return "human-wip"; }\n', 'utf8');

    const dataDir = makeTempDir('osmat-dirty-glob-');
    const arbiter = new RepoArbiter(dataDir);
    activeClosables.push(arbiter);
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const ops = new ArbiterWorkspaceOps(new NodeWorkspaceOperations(repo, { dataDir }), {
      arbiter,
      runId: 'run-dirty-glob',
      sessionId: 'sess-dirty-glob',
      repoKey,
    });

    const blocked = await ops.writeFile({ path: 'app/[id]/page.tsx', content: 'export default function Page() { return "agent"; }\n' });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('STALE_READ_CONFLICT');
    expect(readFileSync(routeFile, 'utf8')).toContain('human-wip');
  });
});
