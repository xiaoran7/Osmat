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

  it('parses attached and clustered sed flags, inspects w/W/s///w writes, and fails closed on -f or dynamic scripts', () => {
    // Out-of-scope or uninspectable sed mutations must be blocked in both readonly and scoped_shared
    for (const cmd of [
      'sed -i -es/a/b/ package.json',
      'sed -i -nes/a/b/ package.json',
      'sed -i -ne "s/a/b/" package.json',
      'sed -i --expression=s/a/b/ package.json',
      'sed -i -fscript.sed package.json',
      'sed -i -nfscript.sed package.json',
      'sed -i -f script.sed src/ok.ts',
      'sed -i --file=script.sed src/ok.ts',
      'sed -i.bak "s/a/b/" package.json',
      'sed -ie "s/a/b/" package.json',
      "sed -i '' 's/a/b/' package.json",
      'sed -f script.sed src/ok.ts',
      'sed -fscript.sed src/ok.ts',
      'sed -nfscript.sed src/ok.ts',
      'sed --file=script.sed src/ok.ts',
      'sed -n "w package.json" src/ok.ts',
      'sed -n "1,5W package.json" src/ok.ts',
      'sed -n -ewpackage.json src/ok.ts',
      'sed -n -newpackage.json src/ok.ts',
      'sed "s/foo/bar/w package.json" src/ok.ts',
      'sed "s|foo|bar|gw package.json" src/ok.ts',
      'sed -i "s/foo/bar/w package.json" src/ok.ts',
      'sed -n "w" src/ok.ts',
      'sed "s/foo/bar/w" src/ok.ts',
      'sed -e "$SCRIPT" src/ok.ts',
      'sed -e"$SCRIPT" src/ok.ts',
      'sed --expression="$SCRIPT" src/ok.ts',
      'sed "$SCRIPT" src/ok.ts',
      'sed -i -es/a/b/',
      'sed -i -e',
      "sed -n '1e touch x' README.md",
      "sed -n '1s/^.*/echo x/e' README.md",
      "sed 's/a/b/ge' README.md",
      "sed 's/a/b/2e' README.md",
      "sed '1,2e' README.md",
      "sed '{e}' README.md",
      "sed 'p;e' README.md",
      "sed -e 'e id' README.md",
      "sed -ne'1e id' README.md",
      "sed 's|a|b|ge' README.md",
      "printf 'echo x\\n' | sed 'e'",
    ]) {
      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scoped = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(scoped.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scoped.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');
    }

    // In-scope sed mutations (in-place and script writes) are blocked in readonly and allowed in scoped_shared
    for (const cmd of [
      'sed -i -es/a/b/ src/ok.ts',
      'sed -i -nes/a/b/ src/ok.ts',
      'sed -i -ne "s/a/b/" src/ok.ts',
      'sed -i.bak "s/a/b/" src/ok.ts',
      'sed -ie "s/a/b/" src/ok.ts',
      "sed -i '' 's/a/b/' src/ok.ts",
      'sed -n "w src/out.ts" src/ok.ts',
      'sed -n "1,5W src/out.ts" src/ok.ts',
      'sed "s/a/b/gw src/out.ts" src/ok.ts',
      'sed -i "s/a/b/w src/out.ts" src/ok.ts',
      "sed -n 's/a/b/w src/edge.ts' src/a.ts",
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').code, `readonly: ${cmd}`).toBe('READONLY_MODE');
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `in-scope: ${cmd}`).toBe(false);
    }

    // Protected hotspots are enforced for sed script writes and attached -e flags
    const hotspotScope = { allowGlobs: ['**'], allowHotspots: false };
    for (const cmd of ['sed -i -es/a/b/ package.json', 'sed -n "w package.json" src/ok.ts', 'sed "s/a/b/w package.json" src/ok.ts']) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', hotspotScope);
      expect(res.blocked, `hotspot: ${cmd}`).toBe(true);
      expect(res.code, `hotspot: ${cmd}`).toBe('HOTSPOT_PROTECTED');
    }

    // Safe read-only sed commands and /dev/null writes remain allowed in both modes
    for (const cmd of [
      "sed -n '1,20p' src/auth.ts",
      "sed -e 's/word/work/g' src/auth.ts",
      "sed -e 's/a/w package.json/g' src/auth.ts",
      "sed -e 'y/abc/wxy/' src/auth.ts",
      "sed -e '/w package.json/d' src/auth.ts",
      "sed -e '\\#w package.json#d' src/auth.ts",
      "sed -e 's/[w/]/x/g' src/auth.ts",
      "sed '1i world' src/auth.ts",
      "sed -n 'w /dev/null' src/auth.ts",
      "sed 's/a/b/w /dev/null' src/auth.ts",
      'sed -n "1,20p" "$INPUT_FILE"',
      "sed 's/foo/edge/g' src/a.ts",
      "sed '/echo/p' src/a.ts",
      "sed ':end;p' src/a.ts",
      "sed '# e' src/a.ts",
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `readonly: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `scoped_shared: ${cmd}`).toBe(false);
    }
  });

  it('matches abbreviated GNU sed long options and fails closed on unknown or ambiguous -- flags', () => {
    for (const cmd of [
      "sed --in-pl 's/old/new/' package.json",
      "sed --in-pl=.bak 's/old/new/' package.json",
      "sed --in 's/old/new/' package.json",
      "sed --exp='1w package.json' src/ok.ts",
      "sed --exp '1w package.json' src/ok.ts",
      "sed --fi=script.sed src/ok.ts",
      "sed --fi script.sed src/ok.ts",
      "sed --s '1,5p' src/ok.ts",
      "sed --unknown-flag '1,5p' src/ok.ts",
      "sed --exp='1e id' src/ok.ts",
    ]) {
      const ro = detectDestructiveGitCommand(cmd, 'readonly');
      expect(ro.blocked, `readonly: ${cmd}`).toBe(true);
      expect(ro.code, `readonly: ${cmd}`).toBe('READONLY_MODE');

      const scoped = detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope);
      expect(scoped.blocked, `scoped_shared: ${cmd}`).toBe(true);
      expect(scoped.code, `scoped_shared: ${cmd}`).toBe('OUT_OF_SCOPE');
    }

    // Abbreviated --exp= carrying destructive git via GNU e must block across all modes including isolated_worktree
    const sedGitExec = "sed --exp='1e git push --force' src/ok.ts";
    expect(detectDestructiveGitCommand(sedGitExec, 'isolated_worktree').code).toBe('DESTRUCTIVE_GIT_BLOCKED');
    expect(detectDestructiveGitCommand(sedGitExec, 'readonly').code).toBe('DESTRUCTIVE_GIT_BLOCKED');
    expect(detectDestructiveGitCommand(sedGitExec, 'scoped_shared', srcScope).blocked).toBe(true);

    // In-scope abbreviated --in-pl and --exp= writes are blocked in readonly and allowed in scoped_shared
    for (const cmd of ["sed --in-pl 's/a/b/' src/ok.ts", "sed --exp='1w src/out.ts' src/ok.ts"]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').code, `readonly: ${cmd}`).toBe('READONLY_MODE');
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `in-scope: ${cmd}`).toBe(false);
    }

    // Legitimate read-only GNU sed long flags (full and unambiguous prefixes) remain allowed
    for (const cmd of [
      "sed --quiet '1,5p' src/ok.ts",
      "sed --silent '1,5p' src/ok.ts",
      "sed --regexp-extended 's/[0-9]+/N/g' src/ok.ts",
      "sed --posix --separate --unbuffered '1p' src/ok.ts",
      "sed --null-data --sandbox '1p' src/ok.ts",
      "sed --line-length 80 '1l' src/ok.ts",
      "sed --exp='1,5p' src/ok.ts",
      'sed --version',
      'sed --help',
    ]) {
      expect(detectDestructiveGitCommand(cmd, 'readonly').blocked, `readonly: ${cmd}`).toBe(false);
      expect(detectDestructiveGitCommand(cmd, 'scoped_shared', srcScope).blocked, `scoped_shared: ${cmd}`).toBe(false);
    }
  });
});
