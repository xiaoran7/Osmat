import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const sha = /^[0-9a-f]{40}$/i;
const heading = '## [Unreleased]\n\n';

function insertionPoint(text) {
  const start = text.indexOf(heading);
  if (start < 0 || (start > 0 && text[start - 1] !== '\n') || text.match(/^## \[Unreleased\]$/gm)?.length !== 1 ||
      /^(?:<{7}|={7}|>{7})/m.test(text) || /[\r\ufffd]/.test(text))
    throw Error('Expected a clean LF changelog with one Unreleased heading');
  return start + heading.length;
}

function additions(before, after) {
  const offset = insertionPoint(before);
  const length = after.length - before.length;
  if (length < 1 || after.slice(0, offset) + after.slice(offset + length) !== before)
    throw Error('Expected additions immediately below the single Unreleased heading');
  const block = after.slice(offset, offset + length);
  const entries = block.split('\n');
  if (entries.pop() !== '' || entries.some(line => !/^- \S/.test(line) || /[\u0000-\u001f\u007f-\u009f\ufffd]/.test(line)))
    throw Error('Only complete, single-line changelog bullets are supported');
  return entries;
}

function preview(base, changes) {
  insertionPoint(base);
  const existing = base.split('\n');
  const seen = new Set(existing.map(line => line.trimEnd()));
  const entries = [];
  for (const {fork, head} of changes) {
    for (const entry of additions(fork, head)) {
      if (seen.has(entry.trimEnd())) throw Error('Duplicate entry in batch or base');
      seen.add(entry.trimEnd());
      entries.push(entry);
    }
  }
  const total = existing.length + entries.length;
  if (total > 800) throw Error(`Projected CHANGELOG.md: ${total}/800 lines; split or archive first`);
  return {entries, total};
}

function inspect(base, heads) {
  if (heads.length < 1 || heads.length > 5 || ![base, ...heads].every(value => sha.test(value)))
    throw Error('Usage: node scripts/preview-queue-changelog.mjs <base SHA> <1–5 full head SHAs>');
  const git = (...args) => execFileSync('git', ['--no-lazy-fetch', ...args], {encoding:'utf8'});
  const log = commit => git('cat-file', 'blob', `${commit}:CHANGELOG.md`);
  const current = log(base);
  return preview(current, heads.map(head => {
    const fork = git('merge-base', '--all', base, head).trim();
    if (!sha.test(fork)) throw Error('Expected one merge base per candidate');
    return {fork: fork === base ? current : log(fork), head: log(head)};
  }));
}

function selfTest() {
  const fork = heading + '- original\n';
  const head = heading + '- new\n- original\n';
  const base = heading + '- main\n- original\n';
  assert.deepEqual(preview(base, [{fork, head}]), {entries:['- new'], total:base.split('\n').length + 1});
  assert.throws(() => preview(head, [{fork, head}]), /Duplicate/);
  assert.throws(() => preview(base, [{fork, head}, {fork, head}]), /Duplicate/);
  assert.throws(() => additions(fork, head.replace('original', 'edited')), /Expected additions/);
  assert.throws(() => additions(fork, head.replace('- new', '<<<<<<< ours')), /single-line/);
  assert.throws(() => preview(base + '>>>>>>> main\n', [{fork, head}]), /clean LF/);
  assert.throws(() => preview(base + heading, [{fork, head}]), /clean LF/);
  const full = fork + '- old\n'.repeat(800 - fork.split('\n').length);
  assert.throws(() => preview(full, [{fork:full, head:full.replace(heading, heading + '- last\n')}]), /801\/800/);
  console.log('Changelog preview self-test passed');
}

try {
  if (process.argv[2] === '--self-test') {
    selfTest();
  } else {
    const {entries, total} = inspect(process.argv[2], process.argv.slice(3));
    console.error(`Local preview only: +${entries.length}, projected ${total}/800 lines. Review before use.`);
    console.log(entries.join('\n'));
  }
} catch (error) {
  console.error('No changelog preview:', error.message);
  process.exitCode = 1;
}
