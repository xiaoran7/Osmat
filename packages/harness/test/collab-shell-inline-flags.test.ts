/**
 * Regression Tests for Attached Inline Script Flags in Multi-Agent Shell Guard (`collab-shell-inline-flags.test.ts`).
 * Covers attached long/short/combined inline script flags for node, python/python3, ruby, and perl,
 * plus Python CLI execution-entry argument boundaries.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { detectDestructiveGitCommand } from '../src/collab-guards.js';

describe('collab shell guard attached inline script flags', () => {
  const srcScope = { allowGlobs: ['src/**'] };

  it('inspects attached long, short, and combined inline script flags for node, python, python3, ruby, and perl', () => {
    for (const cmd of [
      'node --eval="require(\'fs\').writeFileSync(\'packages/protocol/pwn.ts\', \'x\')"',
      'node --print="require(\'fs\').writeFileSync(\'packages/protocol/pwn.ts\', \'x\')"',
      'node -e"require(\'fs\').writeFileSync(\'packages/protocol/pwn.ts\', \'x\')"',
      'node -p"require(\'fs\').writeFileSync(\'packages/protocol/pwn.ts\', \'x\')"',
      'node -pe "require(\'fs\').writeFileSync(\'packages/protocol/pwn.ts\', \'x\')"',
      'node -e"console.log(1)" --eval="require(\'fs\').writeFileSync(\'packages/protocol/pwn.ts\', \'x\')"',
      'python -c"open(\'packages/protocol/pwn.ts\', \'w\').write(\'x\')"',
      'python3 -c"open(\'packages/protocol/pwn.ts\', \'w\').write(\'x\')"',
      'python3 -uc"open(\'packages/protocol/pwn.ts\', \'w\').write(\'x\')"',
      'python3 -W ignore -c"open(\'packages/protocol/pwn.ts\', \'w\').write(\'x\')"',
      'python3 -uW ignore -c"open(\'packages/protocol/pwn.ts\', \'w\').write(\'x\')"',
      'python3 -X utf8 -c"open(\'packages/protocol/pwn.ts\', \'w\').write(\'x\')"',
      'python3 --check-hash-based-pycs always -c"open(\'packages/protocol/pwn.ts\', \'w\').write(\'x\')"',
      'ruby -e"File.write(\'packages/protocol/pwn.ts\', \'x\')"',
      'ruby -ne"File.write(\'packages/protocol/pwn.ts\', \'x\')"',
      'perl -e"unlink(\'packages/protocol/pwn.ts\')"',
      'perl -E"unlink(\'packages/protocol/pwn.ts\')"',
      'perl -pe"unlink(\'packages/protocol/pwn.ts\')"',
      'perl -e"print 1" -e"unlink(\'packages/protocol/pwn.ts\')"',
      'perl -pie"unlink(\'packages/protocol/pwn.ts\')" src/ok.ts',
      'python3 -c"import os\nos.unlink(\'packages/protocol/pwn.ts\')"',
      'perl -e"my $x = 1;\nunlink(\'packages/protocol/pwn.ts\')"',
      "cat <<'EOF' | python3 - -c\"print(1)\"\nopen('packages/protocol/pwn.ts', 'w').write('x')\nEOF",
    ]) {
      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scoped = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(scoped.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scoped.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');
    }

    // perl -i combined with attached safe -e keeps in-place target tracking intact
    for (const cmd of ['perl -pi -e"s/a/b/" src/ok.ts', 'perl -pie"s/a/b/" src/ok.ts']) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').code, `readonly: ${cmd}`).toBe('READONLY_MODE');
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `in-scope: ${cmd}`).toBe(false);
    }
    for (const cmd of ['perl -pi -e"s/a/b/" packages/protocol/pwn.ts', 'perl -pie"s/a/b/" packages/protocol/pwn.ts']) {
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).code, `out-of-scope: ${cmd}`).toBe('OUT_OF_SCOPE');
    }

    // Safe read-only attached scripts, post-entry Python argv, post-`--` args, unrelated flags, and piped data stay allowed
    for (const cmd of [
      'node --eval="console.log(1)"',
      'node --print="1 + 1"',
      'node -e"console.log(1)"',
      'node -p"1 + 1"',
      'node --env-file=.env script.js',
      'node -- -e "require(\'fs\').writeFileSync(\'packages/protocol/pwn.ts\', \'x\')"',
      'python3 -c"print(1)"',
      'python -c "import sys; print(sys.argv[1])" -c"open(\'example.txt\',\'w\')"',
      'python3 -c"import sys; print(sys.argv[1])" -c"open(\'example.txt\',\'w\')"',
      'python3 script.py -c"open(\'example.txt\',\'w\')"',
      'python3 -m http.server -c"open(\'example.txt\',\'w\')"',
      'python3 -um http.server -c"open(\'example.txt\',\'w\')"',
      'python3 -- -c "open(\'packages/protocol/pwn.ts\', \'w\').write(\'x\')"',
      'ruby -e"puts 1"',
      'ruby -rfileutils script.rb',
      'perl -e"print \'i\'"',
      'perl -E"say 1"',
      'perl -- -e"unlink(\'packages/protocol/pwn.ts\')"',
      "cat <<'EOF' | python3 -c\"import sys; print(sys.stdin.read())\"\nopen('x', 'w')\nEOF",
      "cat <<'EOF' | node --eval=\"console.log(1)\"\nrequire('fs').writeFileSync('x', 'y')\nEOF",
      "cat <<'EOF' | perl -e\"print <>\"\nunlink('x')\nEOF",
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `readonly: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `scoped_shared: ${cmd}`).toBe(false);
    }
  });
});
