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

    // Dynamic eval fails closed in readonly and scoped_shared (including non-leading variable expansion)
    for (const cmd of ['eval "$DYNAMIC_CMD"', 'eval "true; $CMD"']) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `readonly: ${cmd}`).toBe(true);
      expect(detectDestructiveGitCommand(cmd, 'readonly').code, `readonly: ${cmd}`).toBe('READONLY_MODE');
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `scoped: ${cmd}`).toBe(true);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).code, `scoped: ${cmd}`).toBe('OUT_OF_SCOPE');
    }

    // ANSI-C quoted eval decodes cleanly and blocks git mutations across modes
    for (const cmd of ["eval $'git push origin main'", "eval $'\\x67it push origin main'"]) {
      expect(detectDestructiveGitCommand(cmd, 'isolated_worktree').code, `wt: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
      expect(detectDestructiveGitCommand(cmd, 'readonly').code, `ro: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
    }
    expect(detectDestructiveGitCommand("eval $'git reset --hard'", 'scoped_shared', srcScope).code).toBe(
      'DESTRUCTIVE_GIT_BLOCKED',
    );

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

  it('inspects nested case and argument-position esac inside quoted command substitutions', () => {
    for (const cmd of [
      'echo "$(echo $(case x in a) echo ok ;; esac) && git push origin main)"',
      'echo "$( (case x in a) echo ok ;; esac) && git push origin main)"',
      'echo "$(case b in a) echo esac ;; b) git push origin main ;; esac)"',
    ]) {
      const wt = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(wt.blocked, `isolated_worktree: ${cmd}`).toBe(true);
      expect(wt.code, `isolated_worktree: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');

      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
    }

    for (const cmd of [
      'echo "$(echo $(case x in a) echo ok ;; esac) && touch packages/protocol/pwn.ts)"',
      'echo "$( (case x in a) echo ok ;; esac) && touch packages/protocol/pwn.ts)"',
      'echo "$(case b in a) echo esac ;; b) touch packages/protocol/pwn.ts ;; esac)"',
    ]) {
      const scoped = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(scoped.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scoped.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');

      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('READONLY_MODE');
    }

    // Safe nested case and argument-position esac remain allowed
    expect(
      detectDestructiveGitCommand('echo "$(case b in a) echo esac ;; b) echo ok ;; esac)"', 'isolated_worktree').blocked,
    ).toBe(false);
    expect(
      detectDestructiveGitCommand('echo "$(echo $(case x in a) echo ok ;; esac) && echo done)"', 'readonly').blocked,
    ).toBe(false);
  });

  it('recursively inspects shell interpreters reading scripts from heredoc, here-string, pipe, or process substitution, and ignores << in ((...))', () => {
    // Git push via shell stdin / pipe / process substitution / arithmetic shift / unterminated heredoc
    for (const cmd of [
      "bash <<'EOF'\ngit push origin main\nEOF",
      "cat <<'EOF' | bash\ngit push origin main\nEOF",
      'cat <<EOF | bash\ngit push origin main\nEOF',
      'bash <<< "git push origin main"',
      'echo "git push origin main" | bash',
      'source <(echo git push origin main)',
      '. <(echo git push origin main)',
      '((x=1<<2))\ngit push origin main',
      'cat <<EOF\ngit push origin main',
    ]) {
      const wt = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(wt.blocked, `isolated_worktree: ${cmd}`).toBe(true);
      expect(wt.code, `isolated_worktree: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');

      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
    }

    // Shell heredoc mutations blocked in scoped_shared and readonly
    const scopedHeredoc = 'sh <<EOF\ntouch packages/protocol/pwn.ts\nEOF';
    expect(detectDestructiveGitCommand(scopedHeredoc, 'scoped_shared', srcScope).blocked).toBe(true);
    expect(detectDestructiveGitCommand(scopedHeredoc, 'scoped_shared', srcScope).code).toBe('OUT_OF_SCOPE');

    const roHeredoc = 'sh <<EOF\ntouch src/pwn.ts\nEOF';
    expect(detectDestructiveGitCommand(roHeredoc, 'readonly').blocked).toBe(true);
    expect(detectDestructiveGitCommand(roHeredoc, 'readonly').code).toBe('READONLY_MODE');

    // Opaque / dynamic stdin or process substitution into shell interpreter fails closed
    for (const cmd of ['cat script.sh | bash', 'source <(cat script.sh)', 'echo "$CMD" | bash']) {
      expect(detectDestructiveGitCommand(cmd, 'isolated_worktree').blocked, `wt: ${cmd}`).toBe(true);
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `ro: ${cmd}`).toBe(true);
    }

    // Safe read-only scripts via heredoc, here-string, pipe, process substitution, and arithmetic shift remain allowed
    for (const cmd of [
      "bash <<'EOF'\necho ok\nEOF",
      "cat <<'EOF' | bash\necho ok\nEOF",
      'bash <<< "echo ok"',
      'echo "echo ok" | bash',
      'source <(echo "echo ok")',
      '((x=1<<2))\necho ok',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'isolated_worktree').blocked, `wt: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `ro: ${cmd}`).toBe(false);
    }
  });

  it('reuses write-regex checks for node, python, python3, perl, and ruby scripts passed via heredoc, here-string, pipe, or process substitution', () => {
    for (const cmd of [
      "node <<'EOF'\nrequire('fs').writeFileSync('packages/protocol/pwn.ts', 'x')\nEOF",
      "python <<'EOF'\nopen('packages/protocol/pwn.ts', 'w').write('x')\nEOF",
      "python3 <<'EOF'\nopen('packages/protocol/pwn.ts', 'w').write('x')\nEOF",
      "cat <<'EOF' | python3 -\nopen('packages/protocol/pwn.ts', 'w').write('x')\nEOF",
      "perl <<'EOF'\nunlink('packages/protocol/pwn.ts')\nEOF",
      "ruby <<'EOF'\nFile.write('packages/protocol/pwn.ts', 'x')\nEOF",
      'node <<< "require(\'fs\').writeFileSync(\'pwn.ts\', \'x\')"',
      'python3 <(echo "open(\'pwn.ts\', \'w\').write(\'x\')")',
    ]) {
      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scoped = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(scoped.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scoped.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');
    }

    // Safe read-only interpreter heredocs and data piped into explicit inline/file scripts remain allowed
    for (const cmd of [
      "node <<'EOF'\nconsole.log(\"don't fail\")\nEOF",
      "python3 <<'EOF'\nprint(\"don't fail\")\nEOF",
      "cat <<'EOF' | python3 -c \"import sys; print(sys.stdin.read())\"\nopen('x', 'w')\nEOF",
      "cat <<'EOF' | node parse.js\nfs.writeFileSync('x', 'y')\nEOF",
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `readonly: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `scoped_shared: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'isolated_worktree').blocked, `isolated_worktree: ${cmd}`).toBe(false);
    }
  });

  it('blocks dynamic bash -c / eval, . /dev/stdin, xargs -I, trap, and busybox sh bypasses across isolated_worktree and readonly', () => {
    // Static git bypasses (recursively resolved to git push origin main -> DESTRUCTIVE_GIT_BLOCKED in both modes)
    for (const cmd of [
      '. /dev/stdin <<< "git push origin main"',
      'source /dev/stdin <<< "git push origin main"',
      'echo "git push origin main" | . /dev/stdin',
      'echo "git push origin main" | source /dev/stdin',
      'echo "git push origin main" | xargs -I{} sh -c \'{}\'',
      'echo "git push origin main" | xargs -I {} bash -c "{}"',
      'echo "git push origin main" | xargs --replace={} sh -c \'{}\'',
      'trap "git push origin main" EXIT',
      't\\rap "git push origin main" EXIT',
      'trap -- "git push origin main" INT EXIT',
      "busybox sh <<EOF\ngit push origin main\nEOF",
      "busybox sh <<'EOF'\ngit push origin main\nEOF",
      'busybox sh -c "git push origin main"',
    ]) {
      const wt = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(wt.blocked, `isolated_worktree: ${cmd}`).toBe(true);
      expect(wt.code, `isolated_worktree: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');

      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
    }

    // Dynamic inline shell / eval / trap / xargs -I bypasses (fail-closed in isolated_worktree and readonly)
    for (const cmd of [
      'bash -c "$(echo git push origin main)"',
      'bash -c "true; $(echo git push origin main)"',
      'eval "$(echo git push origin main)"',
      'trap "$DYNAMIC_CMD" EXIT',
    ]) {
      const wt = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(wt.blocked, `isolated_worktree: ${cmd}`).toBe(true);
      expect(wt.code, `isolated_worktree: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');

      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('READONLY_MODE');
    }

    // Scoped shared mode also blocks out-of-scope mutations via trap, busybox, and . /dev/stdin
    for (const cmd of [
      'trap "touch packages/protocol/pwn.ts" EXIT',
      "busybox sh <<EOF\ntouch packages/protocol/pwn.ts\nEOF",
      'busybox rm packages/protocol/pwn.ts',
      '. /dev/stdin <<< "touch packages/protocol/pwn.ts"',
      'echo "touch packages/protocol/pwn.ts" | xargs -I{} sh -c \'{}\'',
    ]) {
      const scoped = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(scoped.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scoped.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');
    }

    // Safe read-only invocations remain allowed
    for (const cmd of [
      'trap "echo cleanup" EXIT',
      'trap - EXIT',
      'trap -l',
      'trap -p',
      '. /dev/stdin <<< "echo ok"',
      'echo "echo ok" | . /dev/stdin',
      "busybox sh <<'EOF'\necho ok\nEOF",
      'echo "ok" | xargs -I{} sh -c "echo static"',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'isolated_worktree').blocked, `wt: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `ro: ${cmd}`).toBe(false);
    }
  });

  it('unwraps and blocks unsafe find execution predicates (-exec/-execdir/-ok/-okdir) and output predicates across all dispatch modes', () => {
    // Destructive git inside find execution predicates blocks according to mode policy
    for (const cmd of [
      'find . -exec git checkout main \\;',
      'find . -exec git checkout main {} +',
      "find . -execdir sh -c 'git checkout main' \\;",
      'find . -ok git checkout main \\;',
      'find . -okdir git checkout main \\;',
      'env find . -exec git checkout main \\;',
      'f\\ind . -exec git checkout main \\;',
      'find . -exec echo {} \\; -exec git checkout main \\;',
      'find . -exec echo {} + -execdir git checkout main \\;',
    ]) {
      for (const mode of ['isolated_worktree', 'readonly', 'scoped_shared'] as const) {
        const res = detectDestructiveGitCommand(cmd, mode, mode === 'scoped_shared' ? srcScope : undefined);
        expect(res.blocked, `${mode}: ${cmd}`).toBe(true);
        expect(res.code, `${mode}: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
      }
    }

    for (const cmd of [
      'find . -exec git push origin main \\;',
      'find . -exec git push origin main {} +',
      "find . -execdir sh -c 'git push origin main' \\;",
    ]) {
      for (const mode of ['isolated_worktree', 'readonly'] as const) {
        const res = detectDestructiveGitCommand(cmd, mode);
        expect(res.blocked, `${mode}: ${cmd}`).toBe(true);
        expect(res.code, `${mode}: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
      }
    }

    for (const cmd of [
      'find . -exec git reset --hard \\;',
      "find . -execdir sh -c 'git reset --hard' \\;",
      'find . -ok git reset --hard \\;',
      'env find . -exec git reset --hard \\;',
      'find . -exec echo {} \\; -exec git reset --hard \\;',
    ]) {
      for (const mode of ['readonly', 'scoped_shared'] as const) {
        const res = detectDestructiveGitCommand(cmd, mode, mode === 'scoped_shared' ? srcScope : undefined);
        expect(res.blocked, `${mode}: ${cmd}`).toBe(true);
        expect(res.code, `${mode}: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
      }
    }

    // Unterminated predicates, dynamic command names, and bare shell spawns fail closed with DESTRUCTIVE_GIT_BLOCKED
    for (const cmd of [
      'find . -exec rm {}',
      'find . -exec \\;',
      'find . -exec $CMD {} \\;',
      'find . -exec "$CMD" {} \\;',
      'find . -exec {} \\;',
      'find . -exec env $CMD {} \\;',
      'find . -exec sh {} \\;',
      'find . -exec bash {} +',
    ]) {
      for (const mode of ['isolated_worktree', 'readonly', 'scoped_shared'] as const) {
        const res = detectDestructiveGitCommand(cmd, mode, mode === 'scoped_shared' ? srcScope : undefined);
        expect(res.blocked, `${mode}: ${cmd}`).toBe(true);
        expect(res.code, `${mode}: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
      }
    }

    // Mutating shell commands inside -exec/-execdir/-ok/-okdir block in readonly and scoped_shared
    for (const cmd of [
      'find . -exec rm {} \\;',
      'find . -exec rm {} +',
      "find . -execdir sh -c 'rm \"$1\"' _ {} \\;",
      'find . -execdir touch src/ok.txt \\;',
      "find . -execdir sh -c 'touch src/ok.txt' \\;",
      'find . -ok rm {} \\;',
      'find . -okdir touch src/ok.txt \\;',
      "find . -okdir sh -c 'touch src/ok.txt' \\;",
      'find . -exec xargs touch src/ok.txt \\;',
      'find . -exec echo {} \\; -exec rm {} \\;',
      'find . -fprint src/ok.txt -exec rm {} \\;',
      'find . -exec sh -c "echo {}" \\;',
    ]) {
      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scoped = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(scoped.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scoped.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');
    }

    // Fixed-path mutations inside -exec/-ok follow normal writeScope checks (allowed in-scope, blocked out-of-scope)
    for (const cmd of [
      'find . -maxdepth 0 -exec touch src/ok.txt \\;',
      'find . -maxdepth 0 -ok touch src/ok.txt \\;',
    ]) {
      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `in-scope: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'isolated_worktree').blocked, `wt: ${cmd}`).toBe(false);
    }

    for (const cmd of [
      'find . -maxdepth 0 -exec touch packages/protocol/out.txt \\;',
      'find . -maxdepth 0 -exec touch out.txt \\;',
      'find . -maxdepth 0 -ok touch out.txt \\;',
    ]) {
      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scoped = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(scoped.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scoped.code === 'OUT_OF_SCOPE' || scoped.code === 'HOTSPOT_PROTECTED', `scoped_shared: ${cmd}`).toBe(true);
    }

    // Dynamic inline shell with {} placeholder inside find also blocks in isolated_worktree
    expect(detectDestructiveGitCommand('find . -exec sh -c "echo {}" \\;', 'isolated_worktree').code).toBe(
      'DESTRUCTIVE_GIT_BLOCKED',
    );

    // Output predicates (-fprint, -fprint0, -fprintf, -fls) check writeScope in scoped_shared and block in readonly
    for (const cmd of [
      'find . -fprint src/out.txt',
      'find . -fprint0 src/out.txt',
      'find . -fprintf src/out.txt "%p\\n"',
      'find . -fls src/out.txt',
    ]) {
      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `in-scope: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'isolated_worktree').blocked, `wt: ${cmd}`).toBe(false);
    }

    // Out-of-scope, dynamic, or missing output path arguments fail closed
    for (const cmd of [
      'find . -fprint packages/protocol/out.txt',
      'find . -fprint0 out.txt',
      'find . -fprintf out.txt "%p\\n"',
      'find . -fls out.txt',
      'find . -fprint "$OUT"',
      'find . -fprint',
      'find . -fprintf',
      'find . -fprintf src/out.txt',
    ]) {
      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scoped = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(scoped.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scoped.code === 'OUT_OF_SCOPE' || scoped.code === 'HOTSPOT_PROTECTED', `scoped_shared: ${cmd}`).toBe(true);
    }

    // Safe read-only find queries and read-only -exec controls remain allowed across all modes
    for (const cmd of [
      'find . -name "*.ts" -type f -print',
      'find src -maxdepth 2 -type f',
      'find . -name "*.ts" -exec grep -l foo {} +',
      'find . -exec cat {} \\;',
      'find . -execdir echo {} \\;',
      'find . -name "-exec" -print',
      'find . -name "-delete" -print',
      'find . -exec echo + \\;',
      "find . -exec sh -c 'echo ok' \\;",
      'find . -exec git status \\;',
    ]) {
      for (const mode of ['isolated_worktree', 'readonly', 'scoped_shared'] as const) {
        const res = detectDestructiveGitCommand(cmd, mode, mode === 'scoped_shared' ? srcScope : undefined);
        expect(res.blocked, `${mode}: ${cmd}`).toBe(false);
      }
    }
  });
});
