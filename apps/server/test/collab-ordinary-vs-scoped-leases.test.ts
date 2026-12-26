/**
 * Behavioral regression tests for implicit ordinary chat leases vs explicit `scoped_shared` leases
 * and dynamic same-tree writer-scoped hotspot protection (`collab-ordinary-vs-scoped-leases.test.ts`).
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { recommendCollabDispatchMode } from '@osmat/harness';
import { tryLoadNodeSqlite } from '../src/product-sqlite-schema.js';
import { RepoArbiter, resolveCanonicalRepoIdentity } from '../src/repo-arbiter.js';
import { CollabRuntime } from '../src/routes-collab.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tempDirs: string[] = [];
const activeClosables: Array<{ close: () => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initRealGitRepo(): string {
  const repo = makeTempDir('osmat-implicit-lease-git-');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Tanner']);
  git(['config', 'user.email', 'tanner@osmat.local']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), '{"name":"demo","version":"1.0.0"}\n', 'utf8');
  writeFileSync(join(repo, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n', 'utf8');
  writeFileSync(join(repo, 'src', 'scoped.ts'), 'export const SCOPED = 1;\n', 'utf8');
  writeFileSync(join(repo, 'src', 'other.ts'), 'export const OTHER = 1;\n', 'utf8');
  writeFileSync(join(repo, 'src', 'rename-me.ts'), 'export const RENAME = 1;\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'chore: initial commit']);
  return repo;
}

function createRuntime(repo: string) {
  const dataDir = makeTempDir('osmat-implicit-lease-data-');
  const worktreesRoot = makeTempDir('osmat-implicit-lease-wt-');
  const baseWorkspace = new NodeWorkspaceOperations(repo, { dataDir });
  const collab = new CollabRuntime({ dataDir, worktreesRoot, workspace: baseWorkspace });
  activeClosables.push(collab);
  return { dataDir, worktreesRoot, baseWorkspace, collab };
}

afterEach(() => {
  while (activeClosables.length > 0) {
    try { activeClosables.pop()!.close(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Implicit ordinary chat leases vs explicit scoped_shared leases', () => {
  it('S1 & S2: ordinary chat does not block explicit scoped_shared acquisition, and ordinary writes/shell honor explicit claims', async () => {
    const repo = initRealGitRepo();
    const { baseWorkspace, collab } = createRuntime(repo);

    // Ordinary chat acquires an implicit lease on main checkout
    const ordinary = collab.prepareRunWorkspace({
      runId: 'run-ordinary',
      sessionId: 'sess-ordinary',
      workspaceRoot: repo,
      baseWorkspace,
      agentLabel: 'osmat-chat',
      taskTitle: 'Normal Chat',
    });
    expect(ordinary.ok).toBe(true);
    expect(ordinary.restricted).toBe(false);
    expect(collab.arbiter.getLease('run-ordinary')?.implicit).toBe(true);

    // S1: Explicit scoped_shared run acquires cleanly without being blocked by the ordinary chat's implicit lease
    const explicit = collab.prepareRunWorkspace({
      runId: 'run-scoped',
      sessionId: 'sess-scoped',
      workspaceRoot: repo,
      baseWorkspace,
      agentLabel: 'ScopedWorker',
      taskTitle: 'Refactor scoped.ts',
      collabMode: 'scoped_shared',
      writeScope: { allowGlobs: ['src/scoped.ts'] },
    });
    expect(explicit.ok).toBe(true);
    expect(explicit.restricted).toBe(true);
    expect(collab.arbiter.getLease('run-scoped')?.implicit).toBeUndefined();

    // Another overlapping explicit scoped_shared run on the same tree is still rejected
    const overlappingExplicit = collab.prepareRunWorkspace({
      runId: 'run-scoped-2',
      sessionId: 'sess-scoped-2',
      workspaceRoot: repo,
      baseWorkspace,
      agentLabel: 'ScopedWorker2',
      taskTitle: 'Also touch scoped.ts',
      collabMode: 'scoped_shared',
      writeScope: { allowGlobs: ['src/scoped.ts'] },
    });
    expect(overlappingExplicit.ok).toBe(false);
    expect(overlappingExplicit.code).toBe('LEASE_SCOPE_OVERLAP');

    // S2 (file write): Ordinary chat attempting to write or edit claimed src/scoped.ts is rejected with LEASE_SCOPE_OVERLAP
    const directCheck = collab.arbiter.checkWriteAllowed({
      runId: 'run-ordinary',
      repoKey: ordinary.repoKey,
      workspacePath: repo,
      relPath: 'src/scoped.ts',
    });
    expect(directCheck.allowed).toBe(false);
    expect(directCheck.code).toBe('LEASE_SCOPE_OVERLAP');
    expect(directCheck.conflictingLeases?.map((l) => l.runId)).toEqual(['run-scoped']);

    const blockedWrite = await ordinary.workspace.writeFile({
      path: 'src/scoped.ts',
      content: 'export const SCOPED = 999;\n',
    });
    expect(blockedWrite.ok).toBe(false);
    expect(blockedWrite.error).toContain('ScopedWorker');
    expect(blockedWrite.error).toContain('Refactor scoped.ts');
    expect(readFileSync(join(repo, 'src', 'scoped.ts'), 'utf8')).toBe('export const SCOPED = 1;\n');

    // S2 (shell mutation): Ordinary chat attempting shell write or git mv on claimed src/scoped.ts is blocked
    const blockedShell = await ordinary.workspace.execShell({ command: 'echo hack > src/scoped.ts' });
    expect(blockedShell.ok).toBe(false);
    expect(blockedShell.error).toContain('LEASE_SCOPE_OVERLAP');
    expect(blockedShell.error).toContain('ScopedWorker');

    const blockedRename = await ordinary.workspace.execShell({ command: 'git mv src/scoped.ts src/moved.ts' });
    expect(blockedRename.ok).toBe(false);
    expect(blockedRename.error).toContain('LEASE_SCOPE_OVERLAP');
    expect(readFileSync(join(repo, 'src', 'scoped.ts'), 'utf8')).toBe('export const SCOPED = 1;\n');

    // Non-overlapping edits and renames by ordinary chat still succeed
    const nonOverlap = await ordinary.workspace.editFile({
      path: 'src/other.ts',
      oldText: 'OTHER = 1',
      newText: 'OTHER = 2',
    });
    expect(nonOverlap.ok).toBe(true);
    const allowedRename = await ordinary.workspace.execShell({ command: 'git mv src/rename-me.ts src/renamed.ts' });
    expect(allowedRename.ok).toBe(true);
    expect(existsSync(join(repo, 'src', 'renamed.ts'))).toBe(true);

    // Explicit scoped worker can edit its own claimed file cleanly
    const scopedEdit = await explicit.workspace.editFile({
      path: 'src/scoped.ts',
      oldText: 'SCOPED = 1',
      newText: 'SCOPED = 2',
    });
    expect(scopedEdit.ok).toBe(true);

    // Lease interruption/release immediately allows ordinary chat to edit src/scoped.ts after reading
    explicit.release();
    await ordinary.workspace.readFile({ path: 'src/scoped.ts' });
    const afterRelease = await ordinary.workspace.editFile({
      path: 'src/scoped.ts',
      oldText: 'SCOPED = 2',
      newText: 'SCOPED = 3',
    });
    expect(afterRelease.ok).toBe(true);
    ordinary.release();
  });

  it('S3a & S3b: readonly and isolated_worktree siblings do not falsely block hotspots on a solo main-tree ordinary chat', async () => {
    const repo = initRealGitRepo();
    const { dataDir, baseWorkspace, collab } = createRuntime(repo);

    // S3a: Active readonly reviewer on main repo
    const reviewer = collab.prepareRunWorkspace({
      runId: 'run-ro',
      sessionId: 'sess-ro',
      workspaceRoot: repo,
      baseWorkspace,
      agentLabel: 'Reviewer',
      taskTitle: 'Audit code',
      collabMode: 'readonly',
    });
    expect(reviewer.ok).toBe(true);

    // S3b: Active isolated_worktree worker in a separate worktree directory
    const slotRes = await collab.slots.createSlot({ repoPath: repo, taskTitle: 'Isolated task' });
    expect(slotRes.ok).toBe(true);
    const wtPath = slotRes.slot!.worktreePath;
    const wtOps = new NodeWorkspaceOperations(wtPath, { dataDir });
    const wtRun = collab.prepareRunWorkspace({
      runId: 'run-wt',
      sessionId: 'sess-wt',
      workspaceRoot: wtPath,
      baseWorkspace: wtOps,
      agentLabel: 'WorktreeWorker',
      taskTitle: 'Worktree work',
      slotId: slotRes.slot!.slotId,
    });
    expect(wtRun.ok).toBe(true);

    // Solo main-tree ordinary chat can edit hotspots (package.json & CHANGELOG.md) via both file tool and shell
    const ordinary = collab.prepareRunWorkspace({
      runId: 'run-solo-main',
      sessionId: 'sess-solo-main',
      workspaceRoot: repo,
      baseWorkspace,
      agentLabel: 'osmat-chat',
      taskTitle: 'Update version',
    });
    expect(ordinary.ok).toBe(true);

    await ordinary.workspace.readFile({ path: 'package.json' });
    const editPkg = await ordinary.workspace.editFile({
      path: 'package.json',
      oldText: '"1.0.0"',
      newText: '"1.0.1"',
    });
    expect(editPkg.ok).toBe(true);

    const shellChangelog = await ordinary.workspace.execShell({ command: 'echo "- entry" >> CHANGELOG.md' });
    expect(shellChangelog.ok).toBe(true);

    ordinary.release();
    wtRun.release();
    reviewer.release();
    await collab.slots.removeSlot(slotRes.slot!.slotId);
  });

  it('S4: evaluates same-tree hotspot protection dynamically and symmetrically as writers join and leave', async () => {
    const repo = initRealGitRepo();
    const { baseWorkspace, collab } = createRuntime(repo);

    // Chat A starts solo -> hotspot edits allowed
    const chatA = collab.prepareRunWorkspace({
      runId: 'run-a',
      sessionId: 'sess-a',
      workspaceRoot: repo,
      baseWorkspace,
      agentLabel: 'Chat-A',
      taskTitle: 'Chat A',
    });
    await chatA.workspace.readFile({ path: 'package.json' });
    expect((await chatA.workspace.editFile({ path: 'package.json', oldText: '"1.0.0"', newText: '"1.0.1"' })).ok).toBe(true);

    // Chat B joins the same main checkout -> BOTH A and B are symmetrically blocked on hotspots
    const chatB = collab.prepareRunWorkspace({
      runId: 'run-b',
      sessionId: 'sess-b',
      workspaceRoot: repo,
      baseWorkspace,
      agentLabel: 'Chat-B',
      taskTitle: 'Chat B',
    });
    await chatB.workspace.readFile({ path: 'package.json' });

    const checkA = collab.arbiter.checkWriteAllowed({
      runId: 'run-a',
      repoKey: chatA.repoKey,
      workspacePath: repo,
      relPath: 'package.json',
    });
    const checkB = collab.arbiter.checkWriteAllowed({
      runId: 'run-b',
      repoKey: chatB.repoKey,
      workspacePath: repo,
      relPath: 'package.json',
    });
    expect(checkA.allowed).toBe(false);
    expect(checkA.code).toBe('HOTSPOT_PROTECTED');
    expect(checkB.allowed).toBe(false);
    expect(checkB.code).toBe('HOTSPOT_PROTECTED');

    const shellA = await chatA.workspace.execShell({ command: 'echo "{}" > package.json' });
    const shellB = await chatB.workspace.execShell({ command: 'echo "{}" > package.json' });
    expect(shellA.ok).toBe(false);
    expect(shellA.error).toContain('HOTSPOT_PROTECTED');
    expect(shellB.ok).toBe(false);
    expect(shellB.error).toContain('HOTSPOT_PROTECTED');

    // Once Chat A leaves, Chat B is solo again and can edit package.json
    chatA.release();
    expect((await chatB.workspace.editFile({ path: 'package.json', oldText: '"1.0.1"', newText: '"1.0.2"' })).ok).toBe(true);
    chatB.release();

    // Explicit scoped_shared lease continues honoring its declared writeScope.allowHotspots
    const explicitHotspot = collab.prepareRunWorkspace({
      runId: 'run-explicit-hs',
      sessionId: 'sess-explicit-hs',
      workspaceRoot: repo,
      baseWorkspace,
      agentLabel: 'ReleaseBot',
      taskTitle: 'Bump version',
      collabMode: 'scoped_shared',
      writeScope: { allowGlobs: ['**'], allowHotspots: true },
    });
    const chatC = collab.prepareRunWorkspace({
      runId: 'run-c',
      sessionId: 'sess-c',
      workspaceRoot: repo,
      baseWorkspace,
      agentLabel: 'Chat-C',
      taskTitle: 'Chat C',
    });
    expect(
      collab.arbiter.checkWriteAllowed({
        runId: 'run-explicit-hs',
        repoKey: explicitHotspot.repoKey,
        workspacePath: repo,
        relPath: 'package.json',
      }).allowed,
    ).toBe(true);
    chatC.release();
    explicitHotspot.release();
  });

  it('migrates legacy osmat-collab.db write_leases without is_implicit safely to explicit semantics', () => {
    const sqlite = tryLoadNodeSqlite();
    if (!sqlite) return;
    const repo = initRealGitRepo();
    const dataDir = makeTempDir('osmat-legacy-db-');
    const dbPath = join(dataDir, 'osmat-collab.db');
    const { repoKey } = resolveCanonicalRepoIdentity(repo);
    const futureIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const nowIso = new Date().toISOString();

    const rawDb = new sqlite.DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE write_leases (
        run_id TEXT PRIMARY KEY,
        lease_id TEXT NOT NULL,
        session_id TEXT,
        repo_key TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        slot_id TEXT,
        mode TEXT NOT NULL,
        agent_label TEXT NOT NULL,
        task_title TEXT NOT NULL,
        intent_summary TEXT NOT NULL,
        write_scope_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
    `);
    rawDb.prepare(`
      INSERT INTO write_leases (
        run_id, lease_id, session_id, repo_key, workspace_path, slot_id, mode,
        agent_label, task_title, intent_summary, write_scope_json, created_at, updated_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'legacy-run', 'lease_legacy', 'sess-legacy', repoKey, repo, null, 'scoped_shared',
      'LegacyAgent', 'Legacy Scoped Task', 'Legacy claim', JSON.stringify({ allowGlobs: ['src/scoped.ts'] }),
      nowIso, nowIso, futureIso,
    );
    rawDb.close();

    const arbiter = new RepoArbiter(dataDir);
    activeClosables.push(arbiter);
    const migrated = arbiter.getLease('legacy-run');
    expect(migrated).toBeTruthy();
    expect(migrated?.implicit).toBeUndefined();

    // Legacy row defaults safely to explicit: blocks overlapping explicit acquireLease
    const overlap = arbiter.acquireLease({
      runId: 'new-explicit',
      repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'NewAgent',
      taskTitle: 'Overlap Legacy',
      writeScope: { allowGlobs: ['src/scoped.ts'] },
    });
    expect(overlap.ok).toBe(false);
    expect(overlap.code).toBe('LEASE_SCOPE_OVERLAP');
  });

  it('preserves Intent-CAS stale-read protection across two ordinary chats and sequential worktree merge + conflict recovery', async () => {
    const repo = initRealGitRepo();
    const { baseWorkspace, collab } = createRuntime(repo);

    const chatA = collab.prepareRunWorkspace({
      runId: 'run-cas-a',
      sessionId: 'sess-cas-a',
      workspaceRoot: repo,
      baseWorkspace,
      agentLabel: 'Chat-A',
      taskTitle: 'Edit other.ts A',
      intentSummary: 'Keep Chat-A marker',
    });
    const chatB = collab.prepareRunWorkspace({
      runId: 'run-cas-b',
      sessionId: 'sess-cas-b',
      workspaceRoot: repo,
      baseWorkspace,
      agentLabel: 'Chat-B',
      taskTitle: 'Edit other.ts B',
      intentSummary: 'Keep Chat-B marker',
    });

    // Both read initial version; A edits; B attempts stale write -> STALE_READ_CONFLICT without overwriting A
    await Promise.all([
      chatA.workspace.readFile({ path: 'src/other.ts' }),
      chatB.workspace.readFile({ path: 'src/other.ts' }),
    ]);
    expect((await chatA.workspace.editFile({ path: 'src/other.ts', oldText: 'OTHER = 1', newText: 'OTHER = 10' })).ok).toBe(true);
    const staleB = await chatB.workspace.writeFile({ path: 'src/other.ts', content: 'export const OTHER = 20;\n' });
    expect(staleB.ok).toBe(false);
    expect(staleB.error).toContain('STALE_READ_CONFLICT');
    expect(staleB.error).toContain('Keep Chat-A marker');
    expect(readFileSync(join(repo, 'src', 'other.ts'), 'utf8')).toBe('export const OTHER = 10;\n');

    chatB.release();
    chatA.release();
    execFileSync('git', ['checkout', '--', 'src/other.ts'], { cwd: repo, stdio: 'pipe' });

    // Independent worktree sequential merge + conflict recovery leaves zero leaked worktrees
    const slot1 = (await collab.slots.createSlot({ repoPath: repo, taskTitle: 'Slot 1' })).slot!;
    const slot2 = (await collab.slots.createSlot({ repoPath: repo, taskTitle: 'Slot 2' })).slot!;
    writeFileSync(join(slot1.worktreePath, 'src', 'other.ts'), 'export const OTHER = 100;\n', 'utf8');
    writeFileSync(join(slot2.worktreePath, 'src', 'other.ts'), 'export const OTHER = 200;\n', 'utf8');

    const m1 = await collab.slots.mergeSlot(slot1.slotId);
    expect(m1.ok).toBe(true);
    expect(m1.cleanedUp).toBe(true);
    expect(readFileSync(join(repo, 'src', 'other.ts'), 'utf8')).toContain('100');

    const m2 = await collab.slots.mergeSlot(slot2.slotId);
    expect(m2.ok).toBe(false);
    expect(m2.code).toBe('REBASE_CONFLICT');
    expect(readFileSync(join(repo, 'src', 'other.ts'), 'utf8')).toContain('100');
    expect((await collab.slots.removeSlot(slot2.slotId)).ok).toBe(true);
    expect(collab.slots.listSlots(resolveCanonicalRepoIdentity(repo).repoKey)).toHaveLength(0);
  });

  it('keeps recommendCollabDispatchMode aligned with acquireLease when an implicit ordinary lease is active', () => {
    const repo = initRealGitRepo();
    const { baseWorkspace, collab } = createRuntime(repo);

    const ordinary = collab.prepareRunWorkspace({
      runId: 'run-ordinary-rec',
      sessionId: 'sess-ordinary-rec',
      workspaceRoot: repo,
      baseWorkspace,
      agentLabel: 'osmat-chat',
      taskTitle: 'Normal Chat',
    });
    expect(ordinary.ok).toBe(true);
    const activeAfterOrdinary = collab.arbiter.listActiveLeases(ordinary.repoKey);
    expect(activeAfterOrdinary).toHaveLength(1);
    expect(activeAfterOrdinary[0]?.implicit).toBe(true);
    expect(activeAfterOrdinary[0]?.writeScope.allowGlobs).toEqual(['**']);

    // Explicit scoped_shared request for src/** must be recommended as scoped_shared (not conflicting with implicit lease)
    const rec1 = recommendCollabDispatchMode({
      isGitRepo: true,
      activeWriteLeases: activeAfterOrdinary,
      requestedScope: { allowGlobs: ['src/**'] },
      preferredMode: 'scoped_shared',
    });
    expect(rec1.recommendedMode).toBe('scoped_shared');
    expect(rec1.activeWriterCount).toBe(1);
    expect(rec1.conflictingRunIds).toEqual([]);

    // Acquiring the same explicit scoped_shared lease succeeds consistently
    const explicit1 = collab.arbiter.acquireLease({
      runId: 'run-explicit-src',
      sessionId: 'sess-explicit-src',
      repoKey: ordinary.repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'ScopedWorker',
      taskTitle: 'Work on src/**',
      writeScope: { allowGlobs: ['src/**'] },
    });
    expect(explicit1.ok).toBe(true);

    // Without preferredMode, overview still counts active writers but does not list implicit lease in conflictingRunIds
    const activeWithBoth = collab.arbiter.listActiveLeases(ordinary.repoKey);
    const recDefault = recommendCollabDispatchMode({
      isGitRepo: true,
      activeWriteLeases: activeWithBoth,
    });
    expect(recDefault.recommendedMode).toBe('isolated_worktree');
    expect(recDefault.activeWriterCount).toBe(2);
    expect(recDefault.conflictingRunIds).toEqual(['run-explicit-src']);

    // A second overlapping explicit request is rejected by both recommender and acquireLease with identical conflict holder
    const rec2 = recommendCollabDispatchMode({
      isGitRepo: true,
      activeWriteLeases: activeWithBoth,
      requestedScope: { allowGlobs: ['src/scoped.ts'] },
      preferredMode: 'scoped_shared',
    });
    expect(rec2.recommendedMode).toBe('isolated_worktree');
    expect(rec2.activeWriterCount).toBe(2);
    expect(rec2.conflictingRunIds).toEqual(['run-explicit-src']);

    const explicit2 = collab.arbiter.acquireLease({
      runId: 'run-explicit-overlap',
      sessionId: 'sess-explicit-overlap',
      repoKey: ordinary.repoKey,
      workspacePath: repo,
      mode: 'scoped_shared',
      agentLabel: 'ScopedWorker2',
      taskTitle: 'Overlap src/scoped.ts',
      writeScope: { allowGlobs: ['src/scoped.ts'] },
    });
    expect(explicit2.ok).toBe(false);
    expect(explicit2.code).toBe('LEASE_SCOPE_OVERLAP');
    expect(explicit2.conflictingLeases?.map((l) => l.runId)).toEqual(['run-explicit-src']);

    collab.arbiter.releaseLease('run-explicit-src');
    ordinary.release();
  });
});
