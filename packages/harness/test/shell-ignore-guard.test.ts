import { describe, expect, it } from 'vitest';
import { extractShellIgnoreTargets } from '../src/shell-ignore-guard.js';

describe('shell-ignore-guard (extractShellIgnoreTargets)', () => {
  it('extracts file targets from common read commands', () => {
    const cases: Array<[string, string[]]> = [
      ['cat .env secrets/key.pem', ['.env', 'secrets/key.pem']],
      ['head -n 20 secrets/key.pem', ['secrets/key.pem']],
      ['tail --lines 50 .env.local', ['.env.local']],
      ['less -N .env', ['.env']],
      ['more secrets/token.txt', ['secrets/token.txt']],
      ['grep -rn "SECRET" secrets/ .env', ['secrets/', '.env']],
      ['grep -e "TOKEN" .env', ['.env']],
      ['grep -f patterns.txt .env', ['patterns.txt', '.env']],
      ['rg -n "API_KEY" secrets/', ['secrets/']],
      ['rg --file=patterns.txt .env', ['patterns.txt', '.env']],
      ['awk -F= \'{print $2}\' .env', ['.env']],
      ['awk -f script.awk secrets/data.csv', ['script.awk', 'secrets/data.csv']],
      ['sed -n "1,5p" .env', ['.env']],
      ['cut -d= -f2 .env', ['.env']],
      ['sort -k1 secrets/list.txt', ['secrets/list.txt']],
      ['uniq -c secrets/list.txt', ['secrets/list.txt']],
      ['wc -l .env', ['.env']],
      ['base64 -w 0 secrets/cert.pem', ['secrets/cert.pem']],
      ['Get-Content -Path .env -TotalCount 5', ['.env']],
      ['Get-Content secrets/key.pem', ['secrets/key.pem']],
    ];

    for (const [cmd, expectedPaths] of cases) {
      const { targets } = extractShellIgnoreTargets(cmd);
      expect(targets.map((t) => t.path), cmd).toEqual(expectedPaths);
      expect(targets.every((t) => t.kind === 'read'), cmd).toBe(true);
    }
  });

  it('extracts read and write targets from mutating commands', () => {
    expect(extractShellIgnoreTargets('rm -rf secrets/key.pem .osmatignore').targets).toEqual([
      expect.objectContaining({ path: 'secrets/key.pem', kind: 'write', source: 'rm' }),
      expect.objectContaining({ path: '.osmatignore', kind: 'write', source: 'rm' }),
    ]);

    expect(extractShellIgnoreTargets('mv .osmatignore .osmatignore.bak').targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '.osmatignore', kind: 'write', source: 'mv' }),
        expect.objectContaining({ path: '.osmatignore.bak', kind: 'write', source: 'mv' }),
      ]),
    );

    expect(extractShellIgnoreTargets('cp .env public/leaked.txt').targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '.env', kind: 'read', source: 'cp' }),
        expect.objectContaining({ path: 'public/leaked.txt', kind: 'write', source: 'cp' }),
      ]),
    );

    expect(extractShellIgnoreTargets('tee -a .osmatignore').targets).toEqual([
      expect.objectContaining({ path: '.osmatignore', kind: 'write', source: 'tee' }),
    ]);

    expect(extractShellIgnoreTargets('touch .osmatignore').targets).toEqual([
      expect.objectContaining({ path: '.osmatignore', kind: 'write', source: 'touch' }),
    ]);

    expect(extractShellIgnoreTargets('chmod 644 .osmatignore').targets).toEqual([
      expect.objectContaining({ path: '.osmatignore', kind: 'write', source: 'chmod' }),
    ]);

    expect(extractShellIgnoreTargets('chown root:root .osmatignore').targets).toEqual([
      expect.objectContaining({ path: '.osmatignore', kind: 'write', source: 'chown' }),
    ]);

    expect(extractShellIgnoreTargets('ln -s .env link.txt').targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '.env', kind: 'read', source: 'ln' }),
        expect.objectContaining({ path: 'link.txt', kind: 'write', source: 'ln' }),
      ]),
    );

    expect(extractShellIgnoreTargets('dd if=.env of=out.txt bs=1024').targets).toEqual([
      expect.objectContaining({ path: '.env', kind: 'read', source: 'dd' }),
      expect.objectContaining({ path: 'out.txt', kind: 'write', source: 'dd' }),
    ]);

    expect(extractShellIgnoreTargets('install -m 644 src.txt .osmatignore').targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'src.txt', kind: 'read', source: 'install' }),
        expect.objectContaining({ path: '.osmatignore', kind: 'write', source: 'install' }),
      ]),
    );

    expect(extractShellIgnoreTargets('sed -i "s/foo/bar/" .osmatignore').targets).toEqual([
      expect.objectContaining({ path: '.osmatignore', kind: 'write', source: 'sed' }),
    ]);

    expect(extractShellIgnoreTargets('sort -o .osmatignore input.txt').targets).toEqual([
      expect.objectContaining({ path: '.osmatignore', kind: 'write', source: 'sort' }),
      expect.objectContaining({ path: 'input.txt', kind: 'read', source: 'sort' }),
    ]);

    expect(extractShellIgnoreTargets('uniq input.txt .osmatignore').targets).toEqual([
      expect.objectContaining({ path: 'input.txt', kind: 'read', source: 'uniq' }),
      expect.objectContaining({ path: '.osmatignore', kind: 'write', source: 'uniq' }),
    ]);

    expect(extractShellIgnoreTargets('gawk -i inplace \'{ sub(/a/, "b"); print }\' .osmatignore').targets).toEqual([
      expect.objectContaining({ path: '.osmatignore', kind: 'write', source: 'awk' }),
    ]);

    expect(extractShellIgnoreTargets('gawk --include=inplace -v x=1 \'{ print }\' k=v .env').targets).toEqual([
      expect.objectContaining({ path: '.env', kind: 'write', source: 'awk' }),
    ]);

    expect(extractShellIgnoreTargets('gawk -e \'{ print $1 > ".osmatignore" }\' secrets/in.txt').targets).toEqual([
      expect.objectContaining({ path: '.osmatignore', kind: 'write', source: 'awk' }),
      expect.objectContaining({ path: 'secrets/in.txt', kind: 'read', source: 'awk' }),
    ]);

    expect(extractShellIgnoreTargets('awk \'{ print $1 >> "secrets/out.txt" }\' input.txt').targets).toEqual([
      expect.objectContaining({ path: 'secrets/out.txt', kind: 'write', source: 'awk' }),
      expect.objectContaining({ path: 'input.txt', kind: 'read', source: 'awk' }),
    ]);

    expect(extractShellIgnoreTargets('gawk -E script.awk secrets/data.csv').targets).toEqual([
      expect.objectContaining({ path: 'script.awk', kind: 'read', source: 'awk' }),
      expect.objectContaining({ path: 'secrets/data.csv', kind: 'read', source: 'awk' }),
    ]);
  });

  it('extracts shell input and output redirections', () => {
    expect(extractShellIgnoreTargets('echo "*" > .osmatignore').targets).toEqual([
      expect.objectContaining({ path: '.osmatignore', kind: 'write', source: 'redir_out' }),
    ]);

    expect(extractShellIgnoreTargets('echo "# comment" >> .osmatignore').targets).toEqual([
      expect.objectContaining({ path: '.osmatignore', kind: 'write', source: 'redir_out' }),
    ]);

    expect(extractShellIgnoreTargets('grep SECRET < .env').targets).toEqual([
      expect.objectContaining({ path: '.env', kind: 'read', source: 'redir_in' }),
    ]);

    expect(extractShellIgnoreTargets('cat < secrets/key.pem > /dev/null').targets).toEqual([
      expect.objectContaining({ path: 'secrets/key.pem', kind: 'read', source: 'redir_in' }),
    ]);
  });

  it('tracks CWD across cd, subshells, env -C, and nested commands', () => {
    expect(extractShellIgnoreTargets('cd secrets && cat key.pem').targets).toEqual([
      expect.objectContaining({ path: 'secrets/key.pem', kind: 'read', source: 'cat' }),
    ]);

    expect(extractShellIgnoreTargets('(cd secrets && head key.pem); cat README.md').targets).toEqual([
      expect.objectContaining({ path: 'secrets/key.pem', kind: 'read', source: 'head' }),
      expect.objectContaining({ path: 'README.md', kind: 'read', source: 'cat' }),
    ]);

    expect(extractShellIgnoreTargets('env -C secrets cat key.pem').targets).toEqual([
      expect.objectContaining({ path: 'secrets/key.pem', kind: 'read', source: 'cat' }),
    ]);

    expect(extractShellIgnoreTargets('sh -c "cat .env"').targets).toEqual([
      expect.objectContaining({ path: '.env', kind: 'read', source: 'cat' }),
    ]);

    expect(extractShellIgnoreTargets('echo $(cat .env)').targets).toEqual([
      expect.objectContaining({ path: '.env', kind: 'read', source: 'cat' }),
    ]);

    expect(extractShellIgnoreTargets('cat key.pem', 'secrets').targets).toEqual([
      expect.objectContaining({ path: 'secrets/key.pem', kind: 'read', source: 'cat' }),
    ]);
  });

  it('extracts write targets from attached, clustered, and abbreviated target-directory and install -d flags', () => {
    for (const [cmd, source] of [
      ['cp -tprotected allowed/a.txt allowed/b.txt', 'cp'],
      ['cp --target-dir=protected allowed/a.txt allowed/b.txt', 'cp'],
      ['cp --target-dir protected allowed/a.txt allowed/b.txt', 'cp'],
      ['cp --target=protected allowed/a.txt allowed/b.txt', 'cp'],
      ['mv -ftprotected allowed/a.txt allowed/b.txt', 'mv'],
      ['mv -ft protected allowed/a.txt allowed/b.txt', 'mv'],
      ['ln -sftprotected allowed/a.txt allowed/b.txt', 'ln'],
    ] as const) {
      expect(extractShellIgnoreTargets(cmd).targets, cmd).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'protected/a.txt', kind: 'write', source }),
          expect.objectContaining({ path: 'protected/b.txt', kind: 'write', source }),
        ]),
      );
    }

    for (const cmd of [
      'install -d protected/sub allowed/sub',
      'install -dm755 protected/sub allowed/sub',
      'install -dv protected/sub allowed/sub',
      'install --dir protected/sub allowed/sub',
    ]) {
      expect(extractShellIgnoreTargets(cmd).targets, cmd).toEqual([
        expect.objectContaining({ path: 'protected/sub', kind: 'write', source: 'install' }),
        expect.objectContaining({ path: 'allowed/sub', kind: 'write', source: 'install' }),
      ]);
    }

    // Dynamic and glob attached target-directory flags preserve fail-closed markers
    expect(extractShellIgnoreTargets('cp -t$DIR allowed/a.txt').targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '$DIR', kind: 'write', dynamic: true, source: 'cp' }),
      ]),
    );
    expect(extractShellIgnoreTargets('cp -t* allowed/a.txt').targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: '*', kind: 'write', hasGlob: true, source: 'cp' }),
      ]),
    );

    // Negative controls: -Stfoo suffix value containing 't', touch -t timestamp, and in-scope -tallowed
    expect(extractShellIgnoreTargets('cp -Stfoo allowed/a.txt allowed/b.txt').targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'allowed/a.txt', kind: 'read', source: 'cp' }),
        expect.objectContaining({ path: 'allowed/b.txt', kind: 'write', source: 'cp' }),
      ]),
    );
    expect(extractShellIgnoreTargets('cp -Stfoo allowed/a.txt allowed/b.txt').targets.some((t) => t.path.startsWith('foo/'))).toBe(false);
    expect(extractShellIgnoreTargets('touch -t 202601010000 allowed/a.txt').targets).toEqual([
      expect.objectContaining({ path: 'allowed/a.txt', kind: 'write', source: 'touch' }),
    ]);
    expect(extractShellIgnoreTargets('cp -tallowed allowed/a.txt').targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'allowed/a.txt', kind: 'read', source: 'cp' }),
        expect.objectContaining({ path: 'allowed/a.txt', kind: 'write', source: 'cp' }),
      ]),
    );
  });

  it('returns no file targets for benign developer commands', () => {
    for (const cmd of ['npm test', 'git status', 'tsc --noEmit', 'echo hello', 'pwd']) {
      expect(extractShellIgnoreTargets(cmd).targets, cmd).toEqual([]);
    }
  });
});
