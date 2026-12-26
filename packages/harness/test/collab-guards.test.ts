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

  it('blocks non-git shell mutations in readonly mode with READONLY_MODE while preserving safe reads and tests', () => {
    for (const cmd of [
      'echo x > src/ui.ts',
      'echo x >> src/ui.ts',
      'printf hi | tee src/ui.ts',
      'rm src/ui.ts',
      'mv src/ui.ts src/ui2.ts',
      'cp src/auth.ts src/ui.ts',
      "sed -i 's/a/b/' src/ui.ts",
      "perl -pi -e 's/a/b/' src/ui.ts",
      'touch src/new.ts',
      'mkdir -p src/newdir',
      'chmod 644 src/ui.ts',
      'chown root src/ui.ts',
      'ln -s src/auth.ts src/link.ts',
      'truncate -s 0 src/ui.ts',
      'dd if=/dev/zero of=src/ui.ts bs=1 count=1',
      'install src/auth.ts src/ui.ts',
      'node -e "require(\'fs\').writeFileSync(\'src/ui.ts\', \'x\')"',
      'python3 -c "open(\'src/ui.ts\', \'w\').write(\'x\')"',
      'sh -c "echo x > src/ui.ts"',
      'echo $(rm src/ui.ts)',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'readonly');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('READONLY_MODE');
    }

    // Mutating git commands in readonly keep DESTRUCTIVE_GIT_BLOCKED
    expect(detectDestructiveGitCommand('git commit -m "x"', 'readonly').code).toBe('DESTRUCTIVE_GIT_BLOCKED');

    // Safe read and test commands remain allowed
    for (const cmd of [
      'cat src/auth.ts',
      'ls -la src',
      'rg "login" src/',
      'git status --short',
      'git diff src/auth.ts',
      'npm test',
      'npx vitest run 2>&1',
      'vitest run >/dev/null 2>&1',
      'rg "foo > bar" src/ 2>/dev/null',
      "sed -n '1,20p' src/auth.ts",
      'node -e "console.log(1)"',
      'sh -c "git status"',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, cmd).toBe(false);
    }
  });

  it('enforces writeScope, protected hotspots, and fail-closed dynamic targets in scoped_shared mode', () => {
    const authScope = { allowGlobs: ['src/auth.ts', 'src/auth/**'] };
    const wildcardScope = { allowGlobs: ['**'] };

    // In-scope mutations are allowed
    for (const cmd of [
      'echo x > src/auth.ts',
      'echo x >> src/auth/helper.ts',
      'printf hi | tee src/auth.ts',
      "sed -i 's/v1/v2/' src/auth.ts",
      'git mv src/auth.ts src/auth/main.ts',
      'git rm src/auth/old.ts',
      'cp src/ui.ts src/auth/copy.ts',
      'rm src/auth/temp.ts',
      'cat src/ui.ts 2>&1 >/dev/null',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', authScope).blocked, cmd).toBe(false);
    }

    // Out-of-scope mutations return OUT_OF_SCOPE
    for (const cmd of [
      'git mv src/ui.ts src/ui-renamed.ts',
      'git mv src/auth.ts src/ui.ts',
      'git rm src/ui.ts',
      'echo x > src/ui.ts',
      'echo x >> src/ui.ts',
      'printf hi | tee src/ui.ts',
      'rm src/ui.ts',
      'mv src/ui.ts src/ui2.ts',
      "sed -i 's/v1/v2/' src/ui.ts",
      'cd src && rm ui.ts',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', authScope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('OUT_OF_SCOPE');
    }

    // Protected hotspots under wildcard scope return HOTSPOT_PROTECTED
    for (const cmd of [
      'echo "{}" > package.json',
      'git rm package.json',
      'git mv src/auth.ts package.json',
      "sed -i 's/1/2/' CHANGELOG.md",
      'rm packages/protocol/src/collaboration.ts',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', wildcardScope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('HOTSPOT_PROTECTED');
    }

    // Unparseable / dynamic / inline-script targets fail closed with OUT_OF_SCOPE
    for (const cmd of [
      'echo x > "$TARGET"',
      'rm $FILE',
      'mv $(echo src/ui.ts) src/auth.ts',
      'git rm src/*.ts',
      'sh -c "$CMD"',
      'node -e "require(\'fs\').writeFileSync(\'src/ui.ts\', \'x\')"',
      'python3 -c "open(\'src/ui.ts\', \'w\').write(\'x\')"',
      'find src | xargs rm',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', authScope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('OUT_OF_SCOPE');
    }
  });

  it('blocks Windows PowerShell/CMD mutators and nested interpreters in readonly and scoped_shared modes', () => {
    const authScope = { allowGlobs: ['src/auth.ts'] };
    const wildcardScope = { allowGlobs: ['**'] };

    // Readonly blocks PowerShell/CMD file mutations, nested scripts, and .NET IO calls
    for (const cmd of [
      'Set-Content src/auth.ts "hack"',
      'Add-Content -Path src\\auth.ts -Value "line"',
      'Clear-Content src/auth.ts',
      'echo hi | Out-File src/auth.ts',
      'echo hi | Tee-Object -FilePath src/auth.ts',
      'Remove-Item src/auth.ts -Force',
      'Copy-Item src/a.ts -Destination src/auth.ts',
      'Move-Item src/auth.ts src/other.ts',
      'Rename-Item src/auth.ts other.ts',
      'New-Item -Path src -Name auth.ts -ItemType File',
      '[IO.File]::WriteAllText("src/auth.ts", "x")',
      '[System.IO.File]::Delete("src/auth.ts")',
      'New-Object System.IO.StreamWriter("src/auth.ts")',
      'powershell -NoProfile -Command "Set-Content src/auth.ts hi"',
      'pwsh -c "Remove-Item src/auth.ts"',
      'powershell.exe -EncodedCommand UwBlAHQALQBDAG8AbgB0AGUAbgB0AA==',
      'powershell -File scripts/mutate.ps1',
      'cmd /c del /f /q src\\auth.ts',
      'cmd.exe /c "echo hi > src\\auth.ts"',
      'Invoke-Expression $script',
      'Invoke-WebRequest https://example.com -OutFile src/auth.ts',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'readonly');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('READONLY_MODE');
    }

    // Safe PowerShell read-only commands and $null redirections stay allowed
    for (const cmd of [
      'Get-Content src/auth.ts',
      'Get-ChildItem src',
      'Select-String -Pattern foo src/auth.ts',
      'npm test 2>$null',
      'echo hi | Tee-Object -Variable captured',
      'powershell -NoProfile -Command "Get-Content src/auth.ts"',
      'cmd /c "dir src"',
      'echo "[IO.File]::WriteAllText(\'a\',\'b\')"',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, cmd).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', authScope).blocked, cmd).toBe(false);
    }

    // scoped_shared allows in-scope PowerShell/CMD writes
    for (const cmd of [
      'Set-Content -Path src\\auth.ts -Value "ok"',
      'Out-File -FilePath src/auth.ts',
      'Copy-Item src/base.ts -Destination src/auth.ts',
      'New-Item -Path src -Name auth.ts -ItemType File',
      'powershell -Command "Set-Content src/auth.ts ok"',
      'cmd /c del src\\auth.ts',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', authScope).blocked, cmd).toBe(false);
    }

    // scoped_shared blocks out-of-scope, hotspot, and unparseable/dynamic Windows writes
    for (const cmd of [
      'Set-Content src/other.ts "bad"',
      'Add-Content -Path src\\other.ts -Value "bad"',
      'Remove-Item src/auth.ts,src/other.ts',
      'Move-Item src/auth.ts src/other.ts',
      'Rename-Item src/auth.ts other.ts',
      'Copy-Item -Destination src/other.ts -Path src/auth.ts',
      'pwsh -Command "Out-File src/other.ts"',
      'cmd /c del /q src\\other.ts',
      'cmd /c del %TARGET%',
      '[IO.File]::WriteAllText("src/auth.ts", "x")',
      'powershell -EncodedCommand UwBlAHQALQBDAG8AbgB0AGUAbgB0AA==',
      'powershell -File scripts/edit.ps1',
      'Set-Content -Value "missing-path"',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', authScope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('OUT_OF_SCOPE');
    }

    for (const cmd of [
      'Set-Content package.json "{}"',
      'powershell -Command "Out-File package.json"',
      'cmd /c del package.json',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', wildcardScope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('HOTSPOT_PROTECTED');
    }
  });

  it('resolves relative shell targets against caller cwd in scoped_shared mode', () => {
    const harnessScope = { allowGlobs: ['packages/harness/**'] };
    const rootIndexScope = { allowGlobs: ['index.ts'] };
    const wildcardScope = { allowGlobs: ['**'] };

    // Inside packages/harness, writing index.ts maps to packages/harness/index.ts
    expect(detectDestructiveGitCommand('echo x > index.ts', 'scoped_shared', harnessScope, 'packages/harness').blocked).toBe(false);
    expect(
      detectDestructiveGitCommand('powershell -Command "Set-Content index.ts x"', 'scoped_shared', harnessScope, 'packages\\harness').blocked,
    ).toBe(false);

    // Same command fails when writeScope only allows repo-root index.ts
    const misScoped = detectDestructiveGitCommand('echo x > index.ts', 'scoped_shared', rootIndexScope, 'packages/harness');
    expect(misScoped.blocked).toBe(true);
    expect(misScoped.code).toBe('OUT_OF_SCOPE');

    // Traversal from subdir to repo-root hotspot package.json is caught as HOTSPOT_PROTECTED
    const hotspot = detectDestructiveGitCommand('echo "{}" > ../../package.json', 'scoped_shared', wildcardScope, 'packages/harness');
    expect(hotspot.blocked).toBe(true);
    expect(hotspot.code).toBe('HOTSPOT_PROTECTED');

    // Escaping or absolute cwd fails closed
    for (const badCwd of ['../outside', '/etc', 'C:\\Windows']) {
      const res = detectDestructiveGitCommand('echo x > index.ts', 'scoped_shared', harnessScope, badCwd);
      expect(res.blocked, badCwd).toBe(true);
      expect(res.code, badCwd).toBe('OUT_OF_SCOPE');
    }
  });

  it('tracks segment-scoped cwd for command substitutions and wrapper directory overrides in scoped_shared mode', () => {
    const srcScope = { allowGlobs: ['src/**'] };

    // 5 command-substitution bypasses (cd + $(), backticks, redirection, /tmp, ..)
    for (const cmd of [
      'cd packages/protocol && echo $(touch src/pwn.ts)',
      'cd packages/protocol && echo `touch src/pwn.ts`',
      'cd packages/protocol && echo $(echo x > src/pwn.ts)',
      'cd /tmp && echo $(rm -rf src/foo)',
      'cd .. && echo $(touch src/pwn.ts)',
      'pushd packages/protocol && echo $(touch src/pwn.ts)',
      'chdir /tmp && echo $(touch src/pwn.ts)',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('OUT_OF_SCOPE');
    }

    // 4 env wrapper directory bypasses + attached/spaced/sudo/dynamic/home/escaping/nested variants
    for (const cmd of [
      'env -C packages/protocol touch src/pwn.ts',
      'env --chdir=packages/protocol touch src/pwn.ts',
      'env -C /tmp rm -rf src/foo',
      'env --chdir=/tmp rm -rf src/foo',
      'env -Cpackages/protocol touch src/pwn.ts',
      'env --chdir packages/protocol touch src/pwn.ts',
      'env -C "$DIR" touch src/ok.ts',
      'env --chdir=~/outside touch src/ok.ts',
      'env --chdir= touch src/ok.ts',
      'env -C .. touch src/ok.ts',
      'env -C packages/protocol sh -c "touch src/pwn.ts"',
      'sudo -D packages/protocol touch src/pwn.ts',
      'sudo --chdir packages/protocol touch src/pwn.ts',
      'sudo --chdir=/tmp rm -rf src/foo',
      'sudo -D .. touch src/ok.ts',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('OUT_OF_SCOPE');
    }

    // Legitimate in-scope command substitutions and wrapper directory overrides remain allowed
    for (const cmd of [
      'cd src && echo $(touch ok.ts)',
      'env -C src touch ok.ts',
      'env --chdir=src touch ok.ts',
      'env -C src sh -c "touch ok.ts"',
      'sudo -D src touch ok.ts',
      'env -C packages/protocol ls && touch src/ok.ts',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, cmd).toBe(false);
    }
  });

  it('parses git global flags across readonly, scoped_shared, and isolated_worktree modes while preserving safe reads', () => {
    const srcScope = { allowGlobs: ['src/**'] };

    // scoped_shared destructive git commands with global flags
    for (const [cmd, expectedRule] of [
      ['git --no-pager reset --hard', 'git_reset'],
      ['git --git-dir=.git --work-tree=. checkout -- .', 'git_checkout_discard_or_switch'],
      ['git --git-dir .git --work-tree . reset --hard', 'git_reset'],
      ['git --no-optional-locks --literal-pathspecs clean -fd', 'git_clean'],
      ['git -p stash push', 'git_stash'],
      ['git --namespace=ns --no-pager add -A', 'git_add_all'],
      ['git --config-env=foo=BAR --no-pager commit -am "bypass"', 'git_commit_all'],
      ['git --exec-path=/usr/lib/git-core rebase main', 'git_history_rewrite'],
    ] as const) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
      expect(res.matchedRule, cmd).toBe(expectedRule);
    }

    // scoped_shared git mv / git rm with global flags still enforce writeScope
    for (const cmd of [
      'git --no-pager rm packages/protocol/src/pwn.ts',
      'git --git-dir=.git --work-tree=. mv src/ok.ts packages/protocol/src/pwn.ts',
      'git -C /tmp rm src/ok.ts',
      'git -C .. rm src/ok.ts',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('OUT_OF_SCOPE');
    }

    // readonly mutating git commands with global flags
    for (const cmd of [
      'git --no-pager commit -m "bypass"',
      'git --git-dir=.git --work-tree=. commit -m "bypass"',
      'git --no-pager reset --hard',
      'git --no-optional-locks branch -D feature',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'readonly');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
      expect(res.matchedRule, cmd).toBe('readonly_git_mutation');
    }

    // isolated_worktree push / main mutations with global flags
    for (const [cmd, expectedRule] of [
      ['git --no-pager push origin main', 'git_push_from_slot'],
      ['git --git-dir=.git --work-tree=. push origin main', 'git_push_from_slot'],
      ['git --no-pager checkout main', 'git_switch_main_from_slot'],
      ['git --git-dir=.git switch master', 'git_switch_main_from_slot'],
      ['git --no-pager branch -D main', 'git_delete_main_branch'],
    ] as const) {
      const res = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
      expect(res.matchedRule, cmd).toBe(expectedRule);
    }

    // Safe read-only and allowed git commands with global flags remain allowed
    for (const cmd of [
      'git --no-pager status',
      'git --no-pager diff',
      'git --no-pager log -n 5',
      'git --no-pager checkout --help',
      'git --no-pager stash list',
      'git --git-dir=.git --work-tree=. stash show',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `readonly: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `scoped_shared: ${cmd}`).toBe(false);
    }
  });

  it('distinguishes optional attached-only, required separate-value, combined, and unknown git commit/checkout flags', () => {
    // Optional attached-only flags (-S/--gpg-sign, -u/--untracked-files) must NEVER swallow a following -a/--all
    for (const cmd of [
      'git commit -S -a -m "all"',
      'git commit --gpg-sign -a -m "all"',
      'git commit --gpg-sign=KEY123 -a -m "all"',
      'git commit -SKEY123 -a -m "all"',
      'git commit -u -a -m "all"',
      'git commit --untracked-files -a -m "all"',
      'git commit -uno -a -m "all"',
      'git commit -S --all -m "all"',
      'git commit -u --all -m "all"',
      'git commit -vS -a -m "all"',
      'git commit -aS -m "all"',
      'git commit -vam "all"',
      'git commit -mfix -a',
      'git commit --message=fix -a',
      // Unknown flags fail closed: never swallow subsequent -a/--all or trailing `a` in a cluster
      'git commit --unknown-flag -a -m "all"',
      'git commit --unknown-flag --all -m "all"',
      'git commit -X -a -m "all"',
      'git commit -Xa -m "all"',
      'git commit -Xm -a',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
      expect(res.matchedRule, cmd).toBe('git_commit_all');
    }

    // Legitimate git commit invocations with required-value or attached-value flags remain allowed
    for (const cmd of [
      'git commit -S -m "signed"',
      'git commit -Sa -m "key-id-a"',
      'git commit --gpg-sign -m "signed"',
      'git commit -u -m "show-untracked"',
      'git commit -m "-a"',
      'git commit --message "-a"',
      'git commit -vm "-a"',
      'git commit -ma',
      'git commit -- -a',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared').blocked, cmd).toBe(false);
    }

    // Optional attached-only -t/--track on checkout/switch must not swallow main/master in isolated_worktree
    for (const cmd of [
      'git checkout -t main',
      'git switch --track main',
      'git checkout -b main',
      'git switch -c master',
      'git checkout --conflict diff3 main',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
      expect(res.matchedRule, cmd).toBe('git_switch_main_from_slot');
    }
    expect(detectDestructiveGitCommand('git checkout -b slot-feature', 'isolated_worktree').blocked).toBe(false);
    expect(detectDestructiveGitCommand('git switch -c slot-feature', 'isolated_worktree').blocked).toBe(false);
  });

  it('fails closed on deep nesting, unclosed quotes, obfuscated git, -- branch targets, branch -m/-M, and --work-tree', () => {
    const srcScope = { allowGlobs: ['src/**'] };

    // Deep nesting and unclosed quotes fail closed in isolated_worktree
    for (const [cmd, expectedRule] of [
      ['echo $(echo $(echo $(echo $(git push origin main))))', 'nested_git_depth_exceeded'],
      ['sh -c \'sh -c "sh -c \\"sh -c \\\\\\"git push origin main\\\\\\"\\""\'', 'nested_git_depth_exceeded'],
      ['git push origin "main', 'unparseable_git_quotes'],
      ['echo "unclosed', 'unparseable_git_quotes'],
    ] as const) {
      const res = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
      expect(res.matchedRule, cmd).toBe(expectedRule);
    }

    // Quoted or backslash-escaped git binary names cannot bypass /\bgit\b/ pre-pruning
    for (const [cmd, mode] of [
      ["'g''it' push origin main", 'isolated_worktree'],
      ['g\\it push origin main', 'isolated_worktree'],
      ["'g''it' reset --hard", 'scoped_shared'],
      ['g\\it reset --hard', 'scoped_shared'],
      ["'g''it' commit -m 'x'", 'readonly'],
      ['g\\it commit -m "x"', 'readonly'],
    ] as const) {
      const res = detectDestructiveGitCommand(cmd, mode, srcScope);
      expect(res.blocked, `${mode}: ${cmd}`).toBe(true);
      expect(res.code, `${mode}: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
    }

    // `--` end-of-options and branch rename (-m/-M/--move) in isolated_worktree
    for (const cmd of [
      'git branch -D -- main',
      'git switch -- main',
      'git branch -m main backup',
      'git branch -M main',
      'git branch --move main backup',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('DESTRUCTIVE_GIT_BLOCKED');
    }
    expect(detectDestructiveGitCommand('git branch -m slot-a slot-b', 'isolated_worktree').blocked).toBe(false);
    expect(detectDestructiveGitCommand('git checkout -- main', 'isolated_worktree').blocked).toBe(false);

    // `--work-tree` fails closed for git rm / git mv in scoped_shared
    for (const cmd of [
      'git --work-tree=packages/protocol rm src/ok.ts',
      'git --work-tree packages/protocol rm src/ok.ts',
      'git --work-tree=packages/protocol mv src/ok.ts src/ok2.ts',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('OUT_OF_SCOPE');
    }
  });

  it('isolates cwdState across subshells, pipelines, conditionals, and popd/pop-location in scoped_shared mode', () => {
    const srcScope = { allowGlobs: ['src/**'] };
    const wildcardScope = { allowGlobs: ['**'] };

    for (const cmd of [
      '(cd src) && touch package.json',
      'cd src | touch package.json',
      'false && cd src || touch package.json',
      'pushd src && popd && touch package.json',
      'push-location src; pop-location; set-content package.json hi',
      'cd src || touch package.json',
      'false && cd src; touch package.json',
      'true || cd src; touch package.json',
      'cd src & touch package.json',
      '((cd src) && touch package.json)',
      'popd && touch ok.ts',
      'pushd src && popd -n && touch package.json',
      'false && { cd src; } || touch package.json',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('OUT_OF_SCOPE');
    }

    // Restored root cwd also enforces hotspot protection under wildcard scope
    for (const cmd of ['(cd src) && touch package.json', 'pushd src && popd && touch package.json']) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', wildcardScope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('HOTSPOT_PROTECTED');
    }

    // Legitimate in-scope subshell, pushd/popd, pipeline, and conditional chains remain allowed
    for (const cmd of [
      '(cd src && touch ok.ts) && touch src/ok2.ts',
      'pushd src && touch ok.ts && popd && touch src/ok2.ts',
      'test -d src && cd src && touch ok.ts',
      'cd src && echo hi | tee ok.ts',
      'cd src; test -f ok.ts || touch ok.ts',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, cmd).toBe(false);
    }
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

    const implicitLease: CollabWriteLease = {
      ...activeLease,
      leaseId: 'lease_implicit',
      runId: 'run_implicit',
      implicit: true,
      writeScope: { allowGlobs: ['**'] },
    };
    expect(
      recommendCollabDispatchMode({
        isGitRepo: true,
        activeWriteLeases: [implicitLease],
        preferredMode: 'scoped_shared',
        requestedScope: { allowGlobs: ['src/**'] },
      }),
    ).toMatchObject({ recommendedMode: 'scoped_shared', activeWriterCount: 1, conflictingRunIds: [] });
    expect(
      recommendCollabDispatchMode({
        isGitRepo: true,
        activeWriteLeases: [implicitLease, activeLease],
        preferredMode: 'scoped_shared',
        requestedScope: { allowGlobs: ['packages/harness/**'] },
      }),
    ).toMatchObject({ recommendedMode: 'isolated_worktree', activeWriterCount: 2, conflictingRunIds: ['run_1'] });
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
