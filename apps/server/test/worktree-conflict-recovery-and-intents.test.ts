/**
 * Real Git worktree conflict recovery (S10), decision-backed conflictIntents persistence (S9),
 * and legacy osmat-worktrees.db schema migration tests (`worktree-conflict-recovery-and-intents.test.ts`).
 * Author: Tanner
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tryLoadNodeSqlite } from '../src/product-sqlite-schema.js';
import { RepoArbiter } from '../src/repo-arbiter.js';
import { WorktreeSlotManager } from '../src/worktree-slot-manager.js';

const tempDirs: string[] = [];
const activeClosables: Array<{ close: () => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initRealGitRepo(): string {
  const repo = makeTempDir('osmat-wt-conflict-git-');
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, windowsHide: true, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Tanner']);
  git(['config', 'user.email', 'tanner@osmat.local']);
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), '{"name":"demo","version":"1.0.0"}\n', 'utf8');
  writeFileSync(join(repo, 'src', 'auth.ts'), 'export function login() {\n  return "v1";\n}\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'chore: initial commit']);
  return repo;
}

afterEach(() => {
  while (activeClosables.length > 0) {
    try { activeClosables.pop()!.close(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('WorktreeSlotManager Conflict Intents Persistence & Recovery', () => {
  it('persists decision-backed conflictIntents on S9 conflict and recovers S10 retry after git merge baseBranch', async () => {
    const repo = initRealGitRepo();
    const dataDir = makeTempDir('osmat-wt-s9s10-data-');
    const worktreesRoot = makeTempDir('osmat-wt-s9s10-root-');
    const arbiter = new RepoArbiter(dataDir);
    const mgr = new WorktreeSlotManager({ arbiter, dataDir, worktreesRoot });
    activeClosables.push(arbiter, mgr);

    const s1 = (await mgr.createSlot({
      repoPath: repo,
      taskTitle: 'Slot 1 OAuth2',
      intentSummary: 'Add OAuth2 PKCE login flow',
      agentId: 'Agent-Slot1',
    })).slot!;
    const s2 = (await mgr.createSlot({
      repoPath: repo,
      taskTitle: 'Slot 2 Auth V3',
      intentSummary: 'Add SAML SSO handler',
      agentId: 'Agent-Slot2',
    })).slot!;

    writeFileSync(join(s1.worktreePath, 'src', 'auth.ts'), 'export function login() {\n  return "oauth2-pkce";\n}\n', 'utf8');
    writeFileSync(join(s2.worktreePath, 'src', 'auth.ts'), 'export function login() {\n  return "saml-sso";\n}\n', 'utf8');

    const m1 = await mgr.mergeSlot(s1.slotId);
    expect(m1.ok).toBe(true);
    expect(m1.decisionRecorded?.summary).toContain(`[Merged ${m1.mergedCommit}] Slot 1 OAuth2`);

    const m2 = await mgr.mergeSlot(s2.slotId);
    expect(m2.ok).toBe(false);
    expect(m2.code).toBe('REBASE_CONFLICT');
    const authIntent = m2.conflictIntents?.find((item) => item.relPath === 'src/auth.ts');
    expect(authIntent).toBeDefined();
    expect(authIntent!.summaries.some((s) => s.includes(`[Merged ${m1.mergedCommit}] Slot 1 OAuth2`))).toBe(true);
    expect(authIntent!.summaries.some((s) => s.includes('[Agent-Slot2: Slot 2 Auth V3] Add SAML SSO handler'))).toBe(true);

    // Persisted across SQLite reload and scanOverlapRadar
    const persisted = mgr.getSlot(s2.slotId);
    expect(persisted?.status).toBe('conflict');
    expect(persisted?.conflictIntents).toEqual(m2.conflictIntents);
    const radar = await mgr.scanOverlapRadar(repo);
    expect(radar.slots.find((item) => item.slotId === s2.slotId)?.conflictIntents).toEqual(m2.conflictIntents);

    // S10: User resolves conflict via `git merge main` inside Slot 2 and retries sequential merge
    try {
      execFileSync('git', ['merge', 'main'], { cwd: s2.worktreePath, windowsHide: true, stdio: 'pipe' });
    } catch { /* expected merge conflict */ }
    writeFileSync(join(s2.worktreePath, 'src', 'auth.ts'), 'export function login() {\n  return "oauth2-pkce+saml-sso";\n}\n', 'utf8');
    execFileSync('git', ['add', 'src/auth.ts'], { cwd: s2.worktreePath, windowsHide: true, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'merge main and preserve oauth2 + saml'], { cwd: s2.worktreePath, windowsHide: true, stdio: 'pipe' });

    const m2Retry = await mgr.mergeSlot(s2.slotId);
    expect(m2Retry).toMatchObject({ ok: true, cleanedUp: true });
    expect(existsSync(s2.worktreePath)).toBe(false);
    expect(readFileSync(join(repo, 'src', 'auth.ts'), 'utf8')).toContain('oauth2-pkce+saml-sso');
    expect(mgr.getSlot(s2.slotId)?.conflictIntents).toBeUndefined();
    const wtList = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8', windowsHide: true })
      .split('\n')
      .filter((line) => line.startsWith('worktree '));
    expect(wtList).toHaveLength(1);
  });

  it('migrates legacy osmat-worktrees.db missing conflict_intents_json idempotently', () => {
    const sqlite = tryLoadNodeSqlite()!;
    const dataDir = makeTempDir('osmat-wt-legacy-db-');
    const dbPath = join(dataDir, 'osmat-worktrees.db');
    const legacyDb = new sqlite.DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE worktree_slots (
        slot_id TEXT PRIMARY KEY, repo_key TEXT NOT NULL, main_repo_path TEXT NOT NULL,
        worktree_path TEXT NOT NULL, branch_name TEXT NOT NULL, base_branch TEXT NOT NULL,
        task_title TEXT NOT NULL, intent_summary TEXT NOT NULL, owner_run_id TEXT,
        owner_session_id TEXT, agent_id TEXT, status TEXT NOT NULL,
        port_offset INTEGER NOT NULL DEFAULT 10, linked_node_modules INTEGER NOT NULL DEFAULT 0,
        copied_includes_json TEXT NOT NULL DEFAULT '[]', changed_files_json TEXT NOT NULL DEFAULT '[]',
        additions INTEGER NOT NULL DEFAULT 0, deletions INTEGER NOT NULL DEFAULT 0,
        conflict_files_json TEXT NOT NULL DEFAULT '[]', last_error TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO worktree_slots (
        slot_id, repo_key, main_repo_path, worktree_path, branch_name, base_branch,
        task_title, intent_summary, status, created_at, updated_at
      ) VALUES (
        'slot_legacy', 'repo-1', '/repo', '/wt/slot_legacy', 'osmat/slot/legacy', 'main',
        'Legacy Slot', 'Old intent', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      );
    `);
    legacyDb.close();

    const arbiter = new RepoArbiter(dataDir);
    const mgr1 = new WorktreeSlotManager({ arbiter, dataDir });
    activeClosables.push(arbiter, mgr1);
    expect(mgr1.getSlot('slot_legacy')).toMatchObject({ slotId: 'slot_legacy', taskTitle: 'Legacy Slot', status: 'active' });
    expect(mgr1.getSlot('slot_legacy')?.conflictIntents).toBeUndefined();
    mgr1.close();

    // Second startup is idempotent
    const mgr2 = new WorktreeSlotManager({ arbiter, dataDir });
    activeClosables.push(mgr2);
    expect(mgr2.getSlot('slot_legacy')?.slotId).toBe('slot_legacy');
  });
});
