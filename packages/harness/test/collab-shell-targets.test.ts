import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROTECTED_HOTSPOTS,
  detectDestructiveGitCommand,
  evaluateWriteScope,
  extractStaticShellMutatingTargets,
} from '../src/index.js';

describe('shell directory-target expansion and static mutating-target extraction', () => {
  const ordinaryHotspotScope = { allowGlobs: ['**'], allowHotspots: false };

  it('expands directory targets for cp, cp -t, mv, git mv, ln, and install against protected hotspots', () => {
    const hotspotCommands = [
      'cp apps/web/src/draft/App.tsx apps/web/src/',
      'cp -t apps/web/src apps/web/src/draft/App.tsx',
      'cp --target-directory=apps/web/src apps/web/src/draft/App.tsx',
      'cp apps/web/src/draft/App.tsx apps/web/src',
      'mv apps/web/src/draft/App.tsx apps/web/src/',
      'mv -t apps/web/src apps/web/src/draft/App.tsx',
      'git mv -f apps/web/src/draft/App.tsx apps/web/src/',
      'ln -sf apps/web/src/draft/App.tsx apps/web/src/',
      'install -m 0644 apps/web/src/draft/App.tsx apps/web/src/',
      'install -t apps/web/src apps/web/src/draft/App.tsx',
      'cp tmp/a.ts apps/web/src/draft/App.tsx apps/web/src',
      'cp tmp/package.json .',
    ];
    for (const cmd of hotspotCommands) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', ordinaryHotspotScope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('HOTSPOT_PROTECTED');
    }
  });

  it('validates expanded destination paths against custom sibling claim evaluators', () => {
    const claimed = new Set(['src/claimed.ts']);
    const claimEvaluator = (relPath: string, scope: { allowGlobs: string[]; allowHotspots?: boolean }) => {
      if (claimed.has(relPath)) {
        return { allowed: false, code: 'LEASE_SCOPE_OVERLAP' as const, reason: `Claimed: ${relPath}` };
      }
      return evaluateWriteScope(relPath, scope, DEFAULT_PROTECTED_HOTSPOTS);
    };

    for (const cmd of [
      'cp tmp/claimed.ts src/',
      'cp -t src tmp/claimed.ts',
      'cp tmp/claimed.ts src',
      'mv tmp/claimed.ts src/',
      'git mv -f tmp/claimed.ts src/',
      'ln -s tmp/claimed.ts src/',
      'install tmp/claimed.ts src/',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', { allowGlobs: ['**'], allowHotspots: true }, undefined, claimEvaluator);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('LEASE_SCOPE_OVERLAP');
    }
  });

  it('preserves fail-closed blocking for dynamic tokens, globs, and unparseable targets', () => {
    const scope = { allowGlobs: ['src/**'] };
    for (const cmd of [
      'cp $SRC src/',
      'cp tmp/*.ts src/',
      'cp -t $DEST tmp/a.ts',
      'cp -t src',
      'mv tmp/a.ts $DEST/',
      'git mv tmp/a.ts',
      'install -t src',
    ]) {
      const res = detectDestructiveGitCommand(cmd, 'scoped_shared', scope);
      expect(res.blocked, cmd).toBe(true);
      expect(res.code, cmd).toBe('OUT_OF_SCOPE');
    }
  });

  it('extracts deduplicated static mutating targets with segment-level cwd resolution', () => {
    expect(extractStaticShellMutatingTargets('git status && ls -la && cat src/a.ts')).toEqual([]);
    expect(extractStaticShellMutatingTargets('echo hi > /dev/null')).toEqual([]);

    expect(extractStaticShellMutatingTargets('echo 1 > src/a.ts && echo 2 >> src/a.ts')).toEqual(['src/a.ts']);
    expect(extractStaticShellMutatingTargets('cd apps/server && sed -i "s/a/b/" src/a.ts')).toEqual([
      'apps/server/src/a.ts',
    ]);
    expect(extractStaticShellMutatingTargets('sed -i -es/a/b/ package.json')).toEqual(['package.json']);
    expect(extractStaticShellMutatingTargets('sed -i -nes/a/b/ src/a.ts src/b.ts')).toEqual(['src/a.ts', 'src/b.ts']);
    expect(extractStaticShellMutatingTargets('sed -ie "s/a/b/" src/a.ts')).toEqual(['src/a.ts']);
    expect(extractStaticShellMutatingTargets('sed -n "w package.json" src/a.ts')).toEqual(['package.json']);
    expect(extractStaticShellMutatingTargets('sed -n "1,2W src/out.ts" src/a.ts')).toEqual(['src/out.ts']);
    expect(extractStaticShellMutatingTargets('sed -i "s/a/b/w src/out.ts" src/a.ts')).toEqual(['src/a.ts', 'src/out.ts']);
    expect(extractStaticShellMutatingTargets("sed 's[a[marker[w out.txt' input.txt")).toEqual(['out.txt']);
    expect(extractStaticShellMutatingTargets("sed '\\[a[w out.txt' input.txt")).toEqual(['out.txt']);
    expect(extractStaticShellMutatingTargets("sed 's[a\\[b[c[w out.txt' input.txt")).toEqual(['out.txt']);
    expect(extractStaticShellMutatingTargets("sed 's/[/]/x/w out.txt' input.txt")).toEqual(['out.txt']);
    expect(extractStaticShellMutatingTargets("sed 's[a[b[' input.txt")).toEqual([]);
    expect(extractStaticShellMutatingTargets("sed 's/[/]/x/' input.txt")).toEqual([]);
    expect(extractStaticShellMutatingTargets('sed -n "w /dev/null" src/a.ts')).toEqual([]);
    expect(
      extractStaticShellMutatingTargets('(cd apps/server && cp ../tmp/a.ts src/) && touch root.ts'),
    ).toEqual(['apps/server/src/a.ts', 'root.ts']);
    expect(extractStaticShellMutatingTargets('cp -t src tmp/a.ts tmp/b.ts', 'apps/web')).toEqual([
      'apps/web/src/a.ts',
      'apps/web/src/b.ts',
    ]);
    expect(extractStaticShellMutatingTargets('cp tmp/a.ts src')).toEqual(['src', 'src/a.ts']);
    expect(extractStaticShellMutatingTargets('mv tmp/a.ts src/')).toEqual(['tmp/a.ts', 'src/a.ts']);
    expect(extractStaticShellMutatingTargets('git mv -f tmp/a.ts src/')).toEqual(['tmp/a.ts', 'src/a.ts']);
    expect(extractStaticShellMutatingTargets('rm $DYNAMIC && echo ok > src/a.ts')).toEqual(['src/a.ts']);
  });
});
