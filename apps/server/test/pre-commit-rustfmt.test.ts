import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const PRE_COMMIT_HOOK = join(REPO_ROOT, '.githooks/pre-commit');

const HAS_SH =
  process.platform !== 'win32' &&
  spawnSync('sh', ['-c', 'exit 0'], { encoding: 'utf8' }).status === 0;
const HAS_RUSTFMT =
  spawnSync('rustfmt', ['--version'], { encoding: 'utf8' }).status === 0;

const FORMATTED_RS = `mod sibling_not_exported;

fn main() {
    println!("hello");
}
`;

const UNFORMATTED_RS = `mod sibling_not_exported;
fn main(){println!("hello");}
`;

const tempDirs: string[] = [];

function runGit(cwd: string, args: string[]) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res;
}

function createGitFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-pre-commit-rustfmt-'));
  tempDirs.push(dir);
  runGit(dir, ['init']);
  runGit(dir, ['config', 'user.name', 'Test User']);
  runGit(dir, ['config', 'user.email', 'test@example.com']);
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'pre-commit-fixture',
        private: true,
        scripts: {
          'check:lines': 'node -e ""',
          'check:css': 'node -e ""',
          'check:versions': 'node -e ""',
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  return dir;
}

function writeRepoFile(dir: string, relPath: string, content: string) {
  const absPath = join(dir, relPath);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content, 'utf8');
}

function runPreCommit(cwd: string) {
  return spawnSync('sh', [PRE_COMMIT_HOOK], {
    cwd,
    encoding: 'utf8',
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('.githooks/pre-commit rustfmt staged-index gate', () => {
  it.skipIf(!HAS_SH || !HAS_RUSTFMT)(
    'blocks when staged Rust content is unformatted even if working tree is formatted',
    () => {
      const dir = createGitFixture();
      const relPath = 'apps/desktop-win/src-tauri/src/sample.rs';

      writeRepoFile(dir, relPath, UNFORMATTED_RS);
      runGit(dir, ['add', relPath]);
      // Format working tree file without re-staging
      writeRepoFile(dir, relPath, FORMATTED_RS);

      const res = runPreCommit(dir);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(relPath);
      expect(res.stderr).toContain('cd apps/desktop-win && npm run fmt:rust');
    },
  );

  it.skipIf(!HAS_SH || !HAS_RUSTFMT)(
    'passes when staged Rust content is formatted even if working tree has unstaged unformatted edits',
    () => {
      const dir = createGitFixture();
      const relPath = 'apps/desktop-win/src-tauri/src/sample.rs';

      writeRepoFile(dir, relPath, FORMATTED_RS);
      runGit(dir, ['add', relPath]);
      // Dirty the working tree with unformatted Rust code without staging
      writeRepoFile(dir, relPath, UNFORMATTED_RS);

      const res = runPreCommit(dir);
      expect(res.status).toBe(0);
    },
  );

  it.skipIf(!HAS_SH || !HAS_RUSTFMT)(
    'ignores unstaged unformatted Rust files when no Rust files are staged',
    () => {
      const dir = createGitFixture();
      writeRepoFile(dir, 'apps/desktop-win/src-tauri/src/unstaged.rs', UNFORMATTED_RS);
      writeRepoFile(dir, 'README.md', '# fixture\n');
      runGit(dir, ['add', 'README.md']);

      const res = runPreCommit(dir);
      expect(res.status).toBe(0);
    },
  );
});
