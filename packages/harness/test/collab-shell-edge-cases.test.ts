/**
 * Edge-Case Regression Tests for Multi-Agent Shell & Git Guards (`collab-shell-edge-cases.test.ts`).
 * Covers `eval` recursion, heredoc body handling, and `case ...)` / quoted `)` inside `$()`.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { detectDestructiveGitCommand } from '../src/collab-guards.js';

describe('collab shell & git guard edge cases (eval, heredoc, case in command substitution)', () => {
  const srcScope = { allowGlobs: ['src/**'] };

  it('recursively inspects eval commands across isolated_worktree, readonly, and scoped_shared modes', () => {
    for (const cmd of [
      'eval "git push origin main"',
      "eval 'git push origin main'",
      'eval git push origin main',
      'eval -- "git push origin main"',
      'e\\val "git push origin main"',
      'eval "git --no-pager push origin main"',
    ]) {
      const wt = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(wt.blocked, `isolated_worktree: ${cmd}`).toBe(true);
      expect(wt.code, `isolated_worktree: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');

      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
    }

    expect(detectDestructiveGitCommand('eval "git --no-pager reset --hard"', 'readonly').code).toBe('DESTRUCTIVE_GIT_BLOCKED');
    expect(detectDestructiveGitCommand('eval "git --no-pager reset --hard"', 'scoped_shared', srcScope).code).toBe(
      'DESTRUCTIVE_GIT_BLOCKED',
    );

    // Mutating shell commands inside eval are blocked in readonly and out-of-scope scoped_shared
    const roTouch = detectDestructiveGitCommand('eval "touch src/pwn.ts"', 'readonly');
    expect(roTouch.blocked).toBe(true);
    expect(roTouch.code).toBe('READONLY_MODE');

    const oosTouch = detectDestructiveGitCommand('eval "touch packages/protocol/pwn.ts"', 'scoped_shared', srcScope);
    expect(oosTouch.blocked).toBe(true);
    expect(oosTouch.code).toBe('OUT_OF_SCOPE');

    // Dynamic eval fails closed in readonly and scoped_shared
    expect(detectDestructiveGitCommand('eval "$DYNAMIC_CMD"', 'readonly').blocked).toBe(true);
    expect(detectDestructiveGitCommand('eval "$DYNAMIC_CMD"', 'scoped_shared', srcScope).blocked).toBe(true);

    // Legitimate safe eval commands remain allowed
    expect(detectDestructiveGitCommand('eval "echo hello"', 'readonly').blocked).toBe(false);
    expect(detectDestructiveGitCommand('eval "touch src/ok.ts"', 'scoped_shared', srcScope).blocked).toBe(false);
    expect(detectDestructiveGitCommand('eval "echo hello"', 'isolated_worktree').blocked).toBe(false);

    // 4-level eval nesting hits depth limit fail-closed
    const deepEval = 'eval "eval \\"eval \\\\\\"eval \\\\\\\\\\\\\\"git push origin main\\\\\\\\\\\\\\"\\\\\\"\\""';
    expect(detectDestructiveGitCommand(deepEval, 'isolated_worktree').blocked).toBe(true);
  });

  it('skips heredoc bodies so apostrophes do not trigger unparseable_git_quotes while preserving unquoted $() checks', () => {
    const catHeredoc = "cat > a.md <<'EOF'\ndon't fail on apostrophes\nEOF";
    const gitCommitHeredoc = "git commit -F - <<'EOF'\ndon't fail on commit message\nEOF";
    const tabHeredoc = "cat > a.md <<-'EOF'\n\tdon't fail with tabs\n\tEOF";
    const backslashHeredoc = "cat > a.md <<\\EOF\ndon't fail with escaped delimiter\nEOF";
    const unquotedApostropheHeredoc = "cat > a.md <<EOF\ndon't fail in unquoted heredoc\nEOF";

    // Allowed in isolated_worktree (no false positive unparseable_git_quotes)
    for (const cmd of [catHeredoc, gitCommitHeredoc, tabHeredoc, backslashHeredoc, unquotedApostropheHeredoc]) {
      expect(detectDestructiveGitCommand(cmd, 'isolated_worktree').blocked, cmd).toBe(false);
    }

    // Mode guards still apply to the command line itself
    expect(detectDestructiveGitCommand(catHeredoc, 'readonly').code).toBe('READONLY_MODE');
    expect(detectDestructiveGitCommand(catHeredoc, 'scoped_shared', srcScope).code).toBe('OUT_OF_SCOPE');
    expect(detectDestructiveGitCommand(catHeredoc, 'scoped_shared', { allowGlobs: ['a.md'] }).blocked).toBe(false);
    expect(detectDestructiveGitCommand(gitCommitHeredoc, 'readonly').code).toBe('DESTRUCTIVE_GIT_BLOCKED');

    // Unquoted heredoc still inspects command substitutions inside body
    const unquotedSubGit = 'cat <<EOF\n$(git push origin main)\nEOF';
    expect(detectDestructiveGitCommand(unquotedSubGit, 'isolated_worktree').code).toBe('DESTRUCTIVE_GIT_BLOCKED');
    expect(detectDestructiveGitCommand(unquotedSubGit, 'readonly').code).toBe('DESTRUCTIVE_GIT_BLOCKED');

    // Quoted heredoc treats $(...) literally and does not false-positive
    const quotedLiteralSub = "cat > a.md <<'EOF'\n$(git push origin main)\nEOF";
    expect(detectDestructiveGitCommand(quotedLiteralSub, 'isolated_worktree').blocked).toBe(false);

    // Genuine unclosed quotes outside heredoc remain blocked fail-closed
    expect(detectDestructiveGitCommand("echo 'unclosed", 'isolated_worktree').matchedRule).toBe('unparseable_git_quotes');
  });

  it('does not truncate $() prematurely on case ...) patterns or quoted parentheses', () => {
    const caseTouch = 'echo $(case x in a) touch packages/protocol/pwn.ts ;; esac)';
    const roRes = detectDestructiveGitCommand(caseTouch, 'readonly');
    expect(roRes.blocked).toBe(true);
    expect(roRes.code).toBe('READONLY_MODE');

    const scopedRes = detectDestructiveGitCommand(caseTouch, 'scoped_shared', srcScope);
    expect(scopedRes.blocked).toBe(true);
    expect(scopedRes.code).toBe('OUT_OF_SCOPE');

    // Case pattern with optional leading `(` and git push inside $()
    for (const cmd of [
      'echo $(case x in a) git push origin main ;; esac)',
      'echo $(case x in (a) git push origin main ;; esac)',
      'echo $(echo hi; case x in a|b) git push origin main ;; esac)',
      'echo $(case x in a) case y in b) git push origin main ;; esac ;; esac)',
      'echo $(echo ")" && git push origin main)',
      "echo $(echo ')' && git push origin main)",
    ]) {
      const wt = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(wt.blocked, `isolated_worktree: ${cmd}`).toBe(true);
      expect(wt.code, `isolated_worktree: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
    }

    // Quoted `)` inside $() followed by out-of-scope touch
    expect(
      detectDestructiveGitCommand('echo $(echo ")" && touch packages/protocol/pwn.ts)', 'scoped_shared', srcScope).blocked,
    ).toBe(true);

    // Safe `case` and literal word "case" in $() remain allowed
    expect(detectDestructiveGitCommand('echo $(case x in a) echo hi ;; esac) && touch src/ok.ts', 'scoped_shared', srcScope).blocked).toBe(
      false,
    );
    expect(detectDestructiveGitCommand('echo $(echo case) && touch src/ok.ts', 'scoped_shared', srcScope).blocked).toBe(false);
  });
});
