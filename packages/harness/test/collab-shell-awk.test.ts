/**
 * Regression Tests for Fail-Closed `awk` / `gawk` / `mawk` / `nawk` Shell Guard (`collab-shell-awk.test.ts`).
 * Covers `>`/`>>` redirections, `system()`, `|`/`|&` pipes, `gawk -i inplace`, `-f`/`-E`/`-l`/`-e`/`-W`,
 * `xargs`, dynamic scripts/targets, destructive `git` inside `system()`/pipes, and benign read-only queries.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { detectDestructiveGitCommand, extractStaticShellMutatingTargets } from '../src/collab-guards.js';

describe('collab shell guard awk/gawk/mawk/nawk inspection', () => {
  const srcScope = { allowGlobs: ['src/**'] };
  const hotspotScope = { allowGlobs: ['**'], allowHotspots: false };

  it('blocks out-of-scope and uninspectable mutating awk vectors in readonly and scoped_shared', () => {
    const blockedCases = [
      // Output redirections `>` and `>>` across awk variants
      'awk \'BEGIN { print "pwn" > "package.json" }\'',
      'gawk \'BEGIN { print "pwn" >> "package.json" }\'',
      'mawk \'BEGIN { printf("%s\\n", "pwn") > "package.json" }\'',
      'nawk \'{ print $0 > "packages/protocol/pwn.ts" }\' src/ok.ts',
      'awk \'BEGIN { print ($1 > 10) > "package.json" }\'',
      'awk \'BEGIN { print $1 / 2 > "package.json" }\'',
      'gawk -e \'{ print $0 > "package.json" }\' src/ok.ts',
      'gawk --source=\'{ print $0 >> "package.json" }\' src/ok.ts',
      'gawk -W source=\'{ print $0 > "package.json" }\' src/ok.ts',
      // In-place editing via gawk -i inplace / --include
      'gawk -i inplace \'{ sub(/a/, "b"); print }\' package.json',
      'gawk -iinplace \'{ print }\' package.json',
      'gawk --include inplace \'{ print }\' package.json',
      'gawk --include=inplace \'{ print }\' package.json',
      'gawk -W include=inplace \'{ print }\' package.json',
      'gawk -i inplace -e \'{ print }\' package.json',
      // system() and command pipes (|, |&, getline)
      'awk \'BEGIN { system("rm -f package.json") }\'',
      'gawk \'BEGIN { system("echo hi") }\'',
      'mawk \'BEGIN { print "rm -f package.json" | "sh" }\'',
      'nawk \'BEGIN { print "pwn" | "tee package.json" }\'',
      'gawk \'BEGIN { print "pwn" |& "tee package.json" }\'',
      'awk \'BEGIN { "touch package.json" | getline }\'',
      'gawk \'BEGIN { "touch package.json" |& getline x }\'',
      // Dynamic targets, system(), pipe, and missing targets
      'awk \'BEGIN { f="package.json"; print "x" > f }\'',
      'awk \'BEGIN { print "x" > "src/" f }\'',
      'awk \'BEGIN { print "x" > "" }\'',
      'awk \'BEGIN { system(cmd) }\'',
      'awk \'BEGIN { print "x" | cmd }\'',
      'awk \'BEGIN { cmd | getline }\'',
      'gawk -i inplace \'{ print }\'',
      'gawk -i inplace \'{ print }\' x=1',
      // External script files, extensions, non-inplace includes, missing/dynamic script args
      'awk -f script.awk src/ok.ts',
      'awk -fscript.awk src/ok.ts',
      'gawk --file=script.awk src/ok.ts',
      'gawk -E script.awk src/ok.ts',
      'gawk --exec=script.awk src/ok.ts',
      'gawk -l filefuncs \'{ print }\' src/ok.ts',
      'gawk --load=filefuncs \'{ print }\' src/ok.ts',
      'gawk -i custom.awk \'{ print }\' src/ok.ts',
      'gawk --include=custom.awk \'{ print }\' src/ok.ts',
      'gawk -e',
      'gawk --source',
      'gawk -i',
      'awk "$AWK_SCRIPT" src/ok.ts',
      'gawk -e "$AWK_SCRIPT" src/ok.ts',
      // xargs fail-closed vectors
      'echo src/ok.ts | xargs gawk -i inplace \'{ print }\'',
      'echo \'{ print "x" > "package.json" }\' | xargs awk',
    ];

    for (const cmd of blockedCases) {
      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scoped = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(scoped.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scoped.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');

      // Non-git awk mutations remain allowed in isolated_worktree
      const isolated = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(isolated.blocked, `isolated_worktree: ${cmd}`).toBe(false);
    }
  });

  it('blocks destructive git commands inside awk system() and pipes across modes', () => {
    const allModesBlockedGitCases = [
      'gawk \'BEGIN { system("git checkout main") }\'',
      'awk \'BEGIN { print "y" | "git update-ref refs/heads/main HEAD" }\'',
      'gawk \'BEGIN { print "y" |& "git config core.hooksPath /tmp/hooks" }\'',
      'awk \'BEGIN { "git branch -D main" | getline }\'',
      'gawk -e \'BEGIN { system("git -c core.sshCommand=sh status") }\'',
    ];

    for (const cmd of allModesBlockedGitCases) {
      for (const mode of ['readonly', 'scoped_shared', 'isolated_worktree'] as const) {
        const res = detectDestructiveGitCommand(cmd, mode, mode === 'scoped_shared' ? srcScope : undefined);
        expect(res.blocked, `${mode}: ${cmd}`).toBe(true);
        expect(res.code, `${mode}: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
      }
    }

    const worktreeBlockedPush = 'gawk \'BEGIN { system("git push --force origin main") }\'';
    expect(detectDestructiveGitCommand(worktreeBlockedPush, 'isolated_worktree').code).toBe('DESTRUCTIVE_GIT_BLOCKED');
    expect(detectDestructiveGitCommand(worktreeBlockedPush, 'readonly').code).toBe('DESTRUCTIVE_GIT_BLOCKED');
    expect(detectDestructiveGitCommand(worktreeBlockedPush, 'scoped_shared', srcScope).blocked).toBe(true);

    const sharedModesBlockedGitCases = [
      'awk \'BEGIN { system("git reset --hard HEAD~1") }\'',
      'awk \'BEGIN { print "y" | "git clean -fd" }\'',
      'gawk -e \'BEGIN { system("git checkout -- .") }\'',
    ];

    for (const cmd of sharedModesBlockedGitCases) {
      for (const mode of ['readonly', 'scoped_shared'] as const) {
        const res = detectDestructiveGitCommand(cmd, mode, mode === 'scoped_shared' ? srcScope : undefined);
        expect(res.blocked, `${mode}: ${cmd}`).toBe(true);
        expect(res.code, `${mode}: ${cmd}`).toBe('DESTRUCTIVE_GIT_BLOCKED');
      }
    }
  });

  it('allows in-scope static awk writes and inplace edits in scoped_shared and extracts static targets', () => {
    const inScopeCases: Array<[string, string[]]> = [
      ['awk \'BEGIN { print "ok" > "src/out.ts" }\'', ['src/out.ts']],
      ['gawk \'BEGIN { print "ok" >> "src/log.ts" }\'', ['src/log.ts']],
      ['mawk \'BEGIN { printf("%s\\n", "ok") > ("src/out.ts") }\'', ['src/out.ts']],
      ['awk \'BEGIN { print "a" > "src/a.ts"; print "b" >> "src/b.ts" }\'', ['src/a.ts', 'src/b.ts']],
      ['gawk -i inplace \'{ sub(/a/, "b"); print }\' src/ok.ts', ['src/ok.ts']],
      ['gawk --include=inplace -v k=1 \'{ print }\' var=2 src/a.ts src/b.ts', ['src/a.ts', 'src/b.ts']],
      ['gawk -i inplace \'{ print $0 > "src/extra.ts" }\' src/in.ts', ['src/in.ts', 'src/extra.ts']],
    ];

    for (const [cmd, expectedTargets] of inScopeCases) {
      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scoped = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(scoped.blocked, `scoped_shared: ${cmd}`).toBe(false);

      const isolated = detectDestructiveGitCommand(cmd, 'isolated_worktree');
      expect(isolated.blocked, `isolated_worktree: ${cmd}`).toBe(false);

      expect(extractStaticShellMutatingTargets(cmd), `targets: ${cmd}`).toEqual(expectedTargets);
    }
  });

  it('enforces protected hotspots for awk static writes and inplace targets', () => {
    for (const cmd of [
      'awk \'BEGIN { print "x" > "package.json" }\'',
      'gawk -i inplace \'{ print }\' package.json',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', hotspotScope);
      expect(res.blocked, `hotspot: ${cmd}`).toBe(true);
      expect(res.code, `hotspot: ${cmd}`).toBe('HOTSPOT_PROTECTED');
    }
  });

  it('allows benign read-only awk queries including comparisons, strings, regexes, comments, and null/std streams', () => {
    const benignCases = [
      'awk \'{ print $1 }\' src/ok.ts',
      'awk -F: \'$3 > 1000 { print $1 }\' src/ok.ts',
      'awk \'NR > 1 && $2 >= 10 { print $1, $2 }\' src/ok.ts',
      'awk \'{ if ($1 > 10) print $1; else print $2 }\' src/ok.ts',
      'awk \'{ print ($1 > 10) }\' src/ok.ts',
      'awk \'{ printf("%d\\n", $1 > 10) }\' src/ok.ts',
      'awk \'{ print "a > b | c" }\' src/ok.ts',
      'awk \'/foo > bar|baz/ { print $0 }\' src/ok.ts',
      'awk \'$1 ~ /a|b/ || $2 ~ /c>d/ { print $1 }\' src/ok.ts',
      'awk \'{ # print "x" > "package.json"\n print $1 }\' src/ok.ts',
      'awk \'{ print $1 / 2, $2 / 3 }\' src/ok.ts',
      'awk \'BEGIN { print "warn" > "/dev/stderr" }\'',
      'awk \'BEGIN { print "info" > "/dev/stdout" }\'',
      'awk \'BEGIN { print "drop" > "/dev/null" }\'',
      'gawk -v limit=10 \'$1 > limit { print $1 }\' src/ok.ts',
      'echo src/ok.ts | xargs awk \'{ print $1 }\'',
      'awk --version',
    ];

    for (const cmd of benignCases) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `readonly: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `scoped_shared: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'isolated_worktree').blocked, `isolated_worktree: ${cmd}`).toBe(false);
      expect(extractStaticShellMutatingTargets(cmd), `targets: ${cmd}`).toEqual([]);
    }
  });

  it('matches abbreviated GNU gawk long and -W options and fails closed on file-writing, unknown, or ambiguous flags', () => {
    const blockedAbbrevCases = [
      // Abbreviated GNU long options
      'gawk --so=\'BEGIN{print "canary" > "package.json"}\'',
      'gawk --so \'BEGIN{print "canary" > "package.json"}\'',
      'gawk --fil=script.awk src/ok.ts',
      'gawk --fil script.awk src/ok.ts',
      'gawk --ex=script.awk src/ok.ts',
      'gawk --ex script.awk src/ok.ts',
      'gawk --in=inplace \'{ print }\' package.json',
      'gawk --in inplace \'{ print }\' package.json',
      'gawk --in=custom.awk \'{ print }\' src/ok.ts',
      'gawk --lo=filefuncs \'{ print }\' src/ok.ts',
      'gawk --lo filefuncs \'{ print }\' src/ok.ts',
      // Abbreviated -W options
      'gawk -W so=\'BEGIN{print "canary" > "package.json"}\'',
      'gawk -W fil=script.awk src/ok.ts',
      'gawk -W ex=script.awk src/ok.ts',
      'gawk -W in=inplace \'{ print }\' package.json',
      'gawk -W lo=filefuncs \'{ print }\' src/ok.ts',
      'gawk -W unknown \'{ print }\' src/ok.ts',
      'gawk -W s \'{ print }\' src/ok.ts',
      // File-writing gawk long options (full and abbreviated)
      'gawk --dump-variables \'{ print }\' src/ok.ts',
      'gawk --du=package.json \'{ print }\' src/ok.ts',
      'gawk --pretty-print=package.json \'{ print }\' src/ok.ts',
      'gawk --pre=package.json \'{ print }\' src/ok.ts',
      'gawk --profile=package.json \'{ print }\' src/ok.ts',
      'gawk --pro=package.json \'{ print }\' src/ok.ts',
      'gawk --gen-pot \'{ print }\' src/ok.ts',
      'gawk -W du=package.json \'{ print }\' src/ok.ts',
      // Unknown and ambiguous -- options
      'gawk --unknown-flag \'{ print $1 }\' src/ok.ts',
      'gawk --fi=script.awk src/ok.ts',
      'gawk --pr=package.json \'{ print }\' src/ok.ts',
      'gawk --s \'{ print $1 }\' src/ok.ts',
    ];

    for (const cmd of blockedAbbrevCases) {
      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scoped = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(scoped.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scoped.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');
    }

    // Abbreviated --so= with destructive git inside system() must block in isolated_worktree too
    const worktreeGit = detectDestructiveGitCommand(
      'gawk --so=\'BEGIN{system("git push --force")}\'',
      'isolated_worktree',
    );
    expect(worktreeGit.blocked).toBe(true);
    expect(worktreeGit.code).toBe('DESTRUCTIVE_GIT_BLOCKED');

    // In-scope abbreviated --in=inplace and --so= writes stay allowed in scoped_shared
    for (const cmd of [
      'gawk --in=inplace \'{ print }\' src/ok.ts',
      'gawk --so=\'BEGIN{print "ok" > "src/out.ts"}\'',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').code, `readonly: ${cmd}`).toBe('READONLY_MODE');
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `in-scope: ${cmd}`).toBe(false);
    }

    // Legitimate read-only GNU gawk long flags (including exact 'lint' vs 'lint-old') remain allowed
    for (const cmd of [
      'gawk --field-separator : \'{ print $1 }\' src/ok.ts',
      'gawk --fie=: \'{ print $1 }\' src/ok.ts',
      'gawk --assign limit=10 \'$1 > limit { print $1 }\' src/ok.ts',
      'gawk --posix --sandbox \'{ print $1 }\' src/ok.ts',
      'gawk --lint --traditional \'{ print $1 }\' src/ok.ts',
      'gawk --lint=fatal \'{ print $1 }\' src/ok.ts',
      'gawk --lint-old \'{ print $1 }\' src/ok.ts',
      'gawk --so=\'{ print $1 }\' src/ok.ts',
      'gawk -W compat \'{ print $1 }\' src/ok.ts',
      'gawk --version',
      'gawk --help',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `readonly: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `scoped_shared: ${cmd}`).toBe(false);
    }
  });
});
