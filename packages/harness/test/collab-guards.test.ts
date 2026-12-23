/**
 * Unit tests for pure isomorphic Multi-Agent Collaboration Guardrails (`collab-guards.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { CollabWriteLease, FileChangeLedgerEntry, WorkspaceDecisionRecord } from '@osmat/protocol';
import {
  detectDestructiveGitCommand,
  doWriteScopesOverlap,
  evaluateWriteScope,
  formatStaleConflictFeedback,
  formatWorkspaceDecisionsDelta,
  normalizeCollabRelPath,
  parseOsc7501Status,
  recommendCollabDispatchMode,
} from '../src/collab-guards.js';

describe('Multi-Agent Collaboration Guardrails (isomorphic)', () => {
  it('enforces WriteScope allowGlobs and protects shared hotspot files from wildcard edits', () => {
    const scope = { allowGlobs: ['packages/harness/**', 'apps/web/src/components/**'] };
    expect(evaluateWriteScope('packages/harness/src/omo-dag.ts', scope).allowed).toBe(true);
    expect(evaluateWriteScope('./packages\\harness\\src\\omo-dag.ts', scope).allowed).toBe(true);

    const outOfScope = evaluateWriteScope('apps/server/src/index.ts', scope);
    expect(outOfScope.allowed).toBe(false);
    expect(outOfScope.code).toBe('OUT_OF_SCOPE');

    const wildcardScope = { allowGlobs: ['**'] };
    const hotspotHit = evaluateWriteScope('package.json', wildcardScope);
    expect(hotspotHit.allowed).toBe(false);
    expect(hotspotHit.code).toBe('HOTSPOT_PROTECTED');

    const protoHotspot = evaluateWriteScope('packages/protocol/src/m1.ts', wildcardScope);
    expect(protoHotspot.allowed).toBe(false);
    expect(protoHotspot.code).toBe('HOTSPOT_PROTECTED');

    // Explicitly pinning the exact non-wildcard hotspot file permits targeted edit
    expect(evaluateWriteScope('package.json', { allowGlobs: ['package.json'] }).allowed).toBe(true);
    // Explicit allowHotspots opt-in permits wildcard edits
    expect(evaluateWriteScope('package.json', { allowGlobs: ['**'], allowHotspots: true }).allowed).toBe(true);
  });

  it('collapses dot and parent segments lexically and fails closed on root-escaping paths', () => {
    expect(normalizeCollabRelPath('packages/harness/./src/./collab-guards.ts')).toBe('packages/harness/src/collab-guards.ts');
    expect(normalizeCollabRelPath('packages/harness/src/../src/collab-guards.ts')).toBe('packages/harness/src/collab-guards.ts');
    expect(normalizeCollabRelPath('packages\\harness\\..\\..\\package.json')).toBe('package.json');
    expect(normalizeCollabRelPath('../outside.ts')).toBe('');
    expect(normalizeCollabRelPath('packages/../../outside.ts')).toBe('');
    expect(normalizeCollabRelPath('a/..')).toBe('');
    expect(normalizeCollabRelPath('.')).toBe('');
    expect(normalizeCollabRelPath('.env')).toBe('.env');
    expect(normalizeCollabRelPath('src/foo..bar.ts')).toBe('src/foo..bar.ts');

    const scope = { allowGlobs: ['packages/harness/**'] };
    expect(evaluateWriteScope('packages/harness/./src/collab-guards.ts', scope).allowed).toBe(true);
    expect(evaluateWriteScope('packages/harness/src/../src/collab-guards.ts', scope).allowed).toBe(true);

    const escapedScope = evaluateWriteScope('packages/harness/../../package.json', scope);
    expect(escapedScope.allowed).toBe(false);
    expect(escapedScope.code).toBe('OUT_OF_SCOPE');

    const escapedHotspot = evaluateWriteScope('packages/harness/../../package.json', { allowGlobs: ['**'] });
    expect(escapedHotspot.allowed).toBe(false);
    expect(escapedHotspot.code).toBe('HOTSPOT_PROTECTED');

    const rootEscape = evaluateWriteScope('../outside.ts', { allowGlobs: ['**'], allowHotspots: true });
    expect(rootEscape.allowed).toBe(false);
    expect(rootEscape.code).toBe('OUT_OF_SCOPE');
  });

  it('rejects absolute paths and does not collapse wildcard parents into broader scopes', () => {
    for (const path of ['/etc/file', '\\root', 'C:\\file', 'c:file', '//host/share', 'src/file\0']) {
      expect(normalizeCollabRelPath(path)).toBe('');
    }
    const malformed = { allowGlobs: ['src/**/../*.ts'] };
    expect(evaluateWriteScope('src/a.ts', malformed).allowed).toBe(false);
    expect(doWriteScopesOverlap(malformed, { allowGlobs: ['src/**'] })).toBe(false);
    const scope = { allowGlobs: ['src\\lib\\..\\features\\**\\a?.ts'] };
    expect(evaluateWriteScope('src/features/sub/ab.ts', scope).allowed).toBe(true);
    expect(doWriteScopesOverlap(scope, { allowGlobs: ['src/features/sub'] })).toBe(true);
    expect(doWriteScopesOverlap(scope, { allowGlobs: ['src/other'] })).toBe(false);
  });

  it('detects overlapping vs disjoint WriteScopes accurately', () => {
    expect(
      doWriteScopesOverlap(
        { allowGlobs: ['packages/harness/**'] },
        { allowGlobs: ['apps/web/src/components/**'] },
      ),
    ).toBe(false);

    expect(
      doWriteScopesOverlap(
        { allowGlobs: ['apps/web/**'] },
        { allowGlobs: ['apps/web/src/components/**'] },
      ),
    ).toBe(true);

    expect(
      doWriteScopesOverlap(
        { allowGlobs: ['**'] },
        { allowGlobs: ['packages/harness/**'] },
      ),
    ).toBe(true);
  });

  it('blocks mode-appropriate destructive Git commands while preserving safe reads and worktree commits', () => {
    expect(detectDestructiveGitCommand('git status --short', 'readonly').blocked).toBe(false);
    expect(detectDestructiveGitCommand('git commit -m "x"', 'readonly').blocked).toBe(true);

    for (const cmd of [
      'git reset --hard HEAD',
      'git checkout -- apps/web/src/App.tsx',
      'git switch feature-b',
      'git restore src/index.ts',
      'git stash push',
      'git clean -fd',
      'git add -A',
      'git add --all',
      'git add -v -A',
      'git add .',
      'git commit -a -m "oops"',
      'git commit -am "oops"',
      'git commit --all -m "oops"',
      'git rebase main',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared').blocked, cmd).toBe(true);
    }

    expect(detectDestructiveGitCommand('git status --short', 'scoped_shared').blocked).toBe(false);
    expect(detectDestructiveGitCommand('git diff src/a.ts', 'scoped_shared').blocked).toBe(false);
    expect(detectDestructiveGitCommand('git add src/a.ts', 'scoped_shared').blocked).toBe(false);
    expect(detectDestructiveGitCommand('git add .env', 'scoped_shared').blocked).toBe(false);
    expect(detectDestructiveGitCommand('git commit -m "fix a bug"', 'scoped_shared').blocked).toBe(false);
    expect(detectDestructiveGitCommand('git commit --allow-empty -m "empty"', 'scoped_shared').blocked).toBe(false);
    expect(detectDestructiveGitCommand('git stash list', 'scoped_shared').blocked).toBe(false);

    // Worktree slots may commit locally on their slot branch, but never push or mutate main directly
    expect(detectDestructiveGitCommand('git add -A && git commit -m "slot"', 'isolated_worktree').blocked).toBe(false);
    expect(detectDestructiveGitCommand('git push origin main', 'isolated_worktree').blocked).toBe(true);
    expect(detectDestructiveGitCommand('git checkout main', 'isolated_worktree').blocked).toBe(true);
  });

  it('formats Intent-CAS anti-revert feedback and tail decision deltas cleanly', () => {
    const entries: FileChangeLedgerEntry[] = [
      {
        id: 'chg_1',
        repoKey: 'repo-1',
        relPath: 'src/auth.ts',
        prevHash: 'h1',
        nextHash: 'h2',
        authorRunId: 'run-a',
        authorLabel: 'Claude Code',
        taskTitle: '修复 401 刷新',
        intentSummary: '新增静默 token 续期并抽取 refreshSession',
        additions: 18,
        deletions: 4,
        createdAt: '2026-12-10T10:00:00.000Z',
      },
    ];
    const msg = formatStaleConflictFeedback('src/auth.ts', entries, 'h2');
    expect(msg).toContain('STALE_READ_CONFLICT');
    expect(msg).toContain('新增静默 token 续期并抽取 refreshSession');
    expect(msg).toContain('PRESERVING');

    const decisions: WorkspaceDecisionRecord[] = [
      {
        decisionId: 'dec_1',
        repoKey: 'repo-1',
        scopeGlobs: ['src/auth.ts'],
        summary: '保持 refreshSession 返回结构兼容移动端',
        doNotRevert: true,
        createdAt: '2026-12-10T10:00:00.000Z',
      },
    ];
    const delta = formatWorkspaceDecisionsDelta(decisions, []);
    expect(delta).toContain('DO NOT REVERT');
    expect(delta).toContain('保持 refreshSession 返回结构兼容移动端');
    expect(formatWorkspaceDecisionsDelta([], [])).toBe('');
  });

  it('recommends dual-track dispatch modes based on active writers and scope overlap', () => {
    const activeLease: CollabWriteLease = {
      leaseId: 'lease_1',
      runId: 'run_1',
      repoKey: 'repo-1',
      workspacePath: '/repo',
      mode: 'scoped_shared',
      agentLabel: 'osmat',
      taskTitle: 'Refactor harness',
      intentSummary: 'Refactor harness',
      writeScope: { allowGlobs: ['packages/harness/**'] },
      createdAt: '2026-12-10T10:00:00.000Z',
      updatedAt: '2026-12-10T10:00:00.000Z',
      expiresAt: '2026-12-10T12:00:00.000Z',
    };

    expect(recommendCollabDispatchMode({ isGitRepo: true, activeWriteLeases: [] }).recommendedMode).toBe('scoped_shared');
    expect(recommendCollabDispatchMode({ isGitRepo: true, activeWriteLeases: [activeLease] }).recommendedMode).toBe('isolated_worktree');
    expect(
      recommendCollabDispatchMode({
        isGitRepo: true,
        activeWriteLeases: [activeLease],
        preferredMode: 'scoped_shared',
        requestedScope: { allowGlobs: ['apps/web/src/components/**'] },
      }).recommendedMode,
    ).toBe('scoped_shared');
    expect(
      recommendCollabDispatchMode({
        isGitRepo: true,
        activeWriteLeases: [activeLease],
        preferredMode: 'scoped_shared',
        requestedScope: { allowGlobs: ['packages/harness/src/omo-dag.ts'] },
      }).recommendedMode,
    ).toBe('isolated_worktree');
  });

  it('parses valid OSC 7501 Program Status Protocol frames and drops malformed ones fail-closed', () => {
    const b64Title = btoa(String.fromCharCode(...new TextEncoder().encode('等待审批')));
    const b64Msg = btoa(String.fromCharCode(...new TextEncoder().encode('Allow git commit?')));
    const seq = `\x1b]7501;state=blocked:kind=permission:progress=45:id=dag/wave1/worker:app=codex:title=${b64Title}:msg=${b64Msg}\x1b\\`;
    const parsed = parseOsc7501Status(seq);
    expect(parsed).toEqual({
      state: 'blocked',
      kind: 'permission',
      progress: 45,
      id: 'dag/wave1/worker',
      app: 'codex',
      title: '等待审批',
      msg: 'Allow git commit?',
    });

    // Spec violations must be rejected fail-closed
    expect(parseOsc7501Status('\x1b]7501;state=working:kind=permission\x1b\\')).toBeNull();
    expect(parseOsc7501Status('\x1b]7501;state=working:progress=120\x1b\\')).toBeNull();
    expect(parseOsc7501Status('\x1b]7501;state=done:progress=10\x1b\\')).toBeNull();
    expect(parseOsc7501Status('\x1b]7501;?\x1b\\')).toBeNull();
    expect(parseOsc7501Status(`\x1b]7501;state=working:msg=${'A'.repeat(4200)}\x1b\\`)).toBeNull();
  });
});
