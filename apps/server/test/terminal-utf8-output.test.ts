/**
 * Regression tests for UTF-8 boundary-safe server terminal decoding.
 * Covers `decodeUtf8Tail`, `Utf8TailRing`, `executeInteractiveTerminal`,
 * `NodeWorkspaceOperations.execShell` streaming deltas and tails, and
 * `BackgroundProcessManager` wrapped log tails.
 *
 * Author: Tanner
 */
import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { BackgroundProcessManager } from '../src/bg-process-manager.js';
import { executeInteractiveTerminal } from '../src/production-executors.js';
import { decodeUtf8Tail, Utf8TailRing } from '../src/utf8-output.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tempDirs: string[] = [];

function makeChineseSpaceWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-终端 中文 空间-'));
  tempDirs.push(dir);
  return dir;
}

function countReplacementChars(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0xfffd) count += 1;
  }
  return count;
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function createFakeChildProcess(pid = 99001): {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
} {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const statusPipe = new PassThrough();
  const child = Object.assign(emitter, {
    pid,
    stdin,
    stdout,
    stderr,
    stdio: [stdin, stdout, stderr, statusPipe],
    killed: false,
    kill: () => true,
  }) as unknown as ChildProcess;
  return { child, stdout, stderr };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('decodeUtf8Tail & Utf8TailRing', () => {
  it.each([
    [['abcdefgh', 'i'], 'bcdefghi'],
    [['ab', 'cde', 'fghijk'], 'defghijk'],
    [['X中文', 'Z!'], '中文Z!'],
    [['中文', 'abcd'], '文abcd'],
  ] as const)('keeps the complete UTF-8 tail of %j across chunk boundaries', (chunks, expected) => {
    const ring = new Utf8TailRing(8);
    for (const chunk of chunks) ring.push(Buffer.from(chunk));
    expect(ring.toUtf8()).toBe(expected);
    expect(ring.overflow).toBe(true);
  });

  it('owns its bytes and retains the exact tail across growth, wrap and split characters', () => {
    const limit = 5000;
    const ring = new Utf8TailRing(limit);
    const source = Buffer.from('甲🙂乙abc'.repeat(1500));
    for (const byte of source) ring.push(Buffer.from([byte]));
    const expected = decodeUtf8Tail(source.subarray(-limit), true);
    expect(ring.byteLength).toBe(limit);
    expect(ring.toUtf8()).toBe(expected);
    ring.push(source);
    source.fill(0);
    expect(ring.toUtf8()).toBe(expected);
    const short = new Utf8TailRing(8);
    short.push(Buffer.from('012345'));
    short.push(Buffer.from('6789'));
    expect(short.toUtf8()).toBe('23456789');
    expect(short.toUtf8()).toBe('23456789');
  });

  it('aligns 3-byte CJK and 4-byte emoji on oversized single chunks and multi-chunk overflow', () => {
    const cjkBuf = Buffer.from('中'.repeat(100), 'utf8'); // 300 bytes
    const cjkRing = new Utf8TailRing(100); // 100 % 3 === 1 -> starts on continuation byte
    cjkRing.push(cjkBuf);
    expect(cjkRing.overflow).toBe(true);
    const cjkText = cjkRing.toUtf8();
    expect(countReplacementChars(cjkText)).toBe(0);
    expect(cjkText).toBe('中'.repeat(33));

    const emojiBuf = Buffer.from('🚀'.repeat(40), 'utf8'); // 160 bytes
    const emojiRing = new Utf8TailRing(41); // 41 % 4 === 1 -> 1 leading continuation byte
    emojiRing.push(emojiBuf.subarray(0, 30));
    emojiRing.push(emojiBuf.subarray(30, 80));
    expect(emojiRing.overflow).toBe(true);
    const emojiText = emojiRing.toUtf8();
    expect(countReplacementChars(emojiText)).toBe(0);
    expect(hasLoneSurrogate(emojiText)).toBe(false);
    expect(emojiText.length).toBeGreaterThan(0);
  });

  it('keeps overflow false when a single chunk equals maxBytes on an empty ring, and sets overflow when non-empty', () => {
    const exact = Buffer.from('中中中中', 'utf8'); // 12 bytes
    const emptyRing = new Utf8TailRing(exact.length);
    emptyRing.push(exact);
    expect(emptyRing.overflow).toBe(false);
    expect(emptyRing.toUtf8()).toBe('中中中中');

    const nonEmptyRing = new Utf8TailRing(exact.length);
    nonEmptyRing.push(Buffer.from('a', 'utf8'));
    nonEmptyRing.push(exact);
    expect(nonEmptyRing.overflow).toBe(true);
    expect(nonEmptyRing.toUtf8()).toBe('中中中中');
  });

  it('caps continuation byte skipping at 3 bytes for all-invalid continuation buffers', () => {
    const invalid = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80]);
    const decoded = decodeUtf8Tail(invalid, true);
    expect(decoded.length).toBe(2);
    expect(countReplacementChars(decoded)).toBe(2);
  });
});

function buildNodeEvalCommand(script: string): string {
  if (process.platform === 'win32') {
    const escapedBin = process.execPath.replaceAll("'", "''");
    const escapedScript = script.replaceAll("'", "''");
    return `& '${escapedBin}' -e '${escapedScript}'`;
  }
  return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

describe('Server terminal UTF-8 decoding in Chinese workspace with spaces', () => {
  it('executeInteractiveTerminal decodes >256 KB CJK and emoji output without U+FFFD and preserves PWD tracking', async () => {
    const wsRoot = makeChineseSpaceWorkspace();
    const subDir = join(wsRoot, '子目录 空间');
    mkdirSync(subDir);
    const workspace = new NodeWorkspaceOperations(wsRoot);
    const sessionCwds = new Map<string, string>();
    const payloadScript = `process.stdout.write('中'.repeat(100000) + '🚀'.repeat(2000));`;
    const command =
      process.platform === 'win32'
        ? `Set-Location -LiteralPath '子目录 空间'; if ($?) { ${buildNodeEvalCommand(payloadScript)} }`
        : `cd "子目录 空间" && ${buildNodeEvalCommand(payloadScript)}`;

    const res = await executeInteractiveTerminal(
      {
        command,
        sessionId: 'utf8-term',
        engine: 'host-shell',
      },
      { workspace, sessionCwds },
    );

    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(countReplacementChars(res.stdout)).toBe(0);
    expect(countReplacementChars(res.stderr)).toBe(0);
    expect(res.stdout.endsWith('🚀'.repeat(2000))).toBe(true);
    expect(res.cwd).toBe(realpathSync(subDir));
  }, 20_000);

  it('execShell streams split CJK/emoji deltas without U+FFFD and aligns >50 KB final tails', async () => {
    const wsRoot = makeChineseSpaceWorkspace();
    const workspace = new NodeWorkspaceOperations(wsRoot);

    const stdoutDeltas: string[] = [];
    const stderrDeltas: string[] = [];
    // Chunk size 4097 is coprime with 3 (CJK) and 4 (emoji) so pipe reads split multi-byte chars.
    const script = [
      `const out = Buffer.from('中🚀'.repeat(12000), 'utf8');`,
      `for (let i = 0; i < out.length; i += 4097) process.stdout.write(out.subarray(i, i + 4097));`,
      `const err = Buffer.from('错🔥'.repeat(200), 'utf8');`,
      `for (let i = 0; i < err.length; i += 5) process.stderr.write(err.subarray(i, i + 5));`,
    ].join(' ');

    const res = await workspace.execShell({
      command: buildNodeEvalCommand(script),
      onOutputDelta: (stream, chunk) => {
        if (stream === 'stdout') stdoutDeltas.push(chunk);
        else stderrDeltas.push(chunk);
      },
    });

    expect(res.ok).toBe(true);
    expect(res.truncated).toBe(true);
    const joinedOut = stdoutDeltas.join('');
    const joinedErr = stderrDeltas.join('');
    expect(countReplacementChars(joinedOut)).toBe(0);
    expect(countReplacementChars(joinedErr)).toBe(0);
    expect(joinedOut).toBe('中🚀'.repeat(12000));
    expect(joinedErr).toBe('错🔥'.repeat(200));
    expect(countReplacementChars(res.stdout)).toBe(0);
    expect(countReplacementChars(res.stderr)).toBe(0);
    expect(res.stdout.endsWith('中🚀'.repeat(100))).toBe(true);
  }, 20_000);

  it('execShell flushes StringDecoder cleanly on timeout and abort without duplicate trailing deltas', async () => {
    const wsRoot = makeChineseSpaceWorkspace();
    const workspace = new NodeWorkspaceOperations(wsRoot);

    const timeoutDeltas: string[] = [];
    const timeoutRes = await workspace.execShell({
      command: buildNodeEvalCommand(
        `process.stdout.write(Buffer.from('中', 'utf8').subarray(0, 2)); setTimeout(() => {}, 10000);`,
      ),
      timeoutMs: process.platform === 'win32' ? 2000 : 250,
      onOutputDelta: (_s, chunk) => timeoutDeltas.push(chunk),
    });
    expect(timeoutRes.timedOut).toBe(true);
    // An incomplete 2-byte UTF-8 prefix flushed once on timeout produces at most one U+FFFD and no duplicates.
    expect(timeoutDeltas.join('')).toBe('\uFFFD');

    const controller = new AbortController();
    const abortDeltas: string[] = [];
    const abortPromise = workspace.execShell({
      command: buildNodeEvalCommand(`process.stdout.write('正常中文'); setTimeout(() => {}, 10000);`),
      signal: controller.signal,
      onOutputDelta: (_s, chunk) => {
        abortDeltas.push(chunk);
        if (abortDeltas.join('').includes('正常中文')) controller.abort();
      },
    });
    const abortRes = await abortPromise;
    expect(abortRes.treeKilled).toBe(true);
    expect(abortDeltas.join('')).toBe('正常中文');
  }, 20_000);

  it('BackgroundProcessManager aligns wrapped 256 KB ring tails and short maxChars emoji tails', async () => {
    const wsRoot = makeChineseSpaceWorkspace();
    const { child, stdout } = createFakeChildProcess();
    const mgr = new BackgroundProcessManager({
      spawnProcess: (() => child) as unknown as typeof spawn,
    });

    const started = mgr.startTask({ workspaceRoot: wsRoot, command: 'echo utf8-test' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    // Emit a single oversized >256 KB buffer of 3-byte CJK (262144 % 3 === 1 -> leading continuation byte).
    const bigCjk = Buffer.from('中'.repeat(100_000), 'utf8');
    stdout.write(bigCjk);

    const cjkLogs = mgr.getLogs(started.task.taskId, 32_000, wsRoot);
    expect(cjkLogs.ok).toBe(true);
    if (cjkLogs.ok) {
      expect(countReplacementChars(cjkLogs.logs)).toBe(0);
      expect(cjkLogs.logs.length).toBeGreaterThan(0);
    }

    const emojiBytes = Buffer.from('🚀'.repeat(1000), 'utf8');
    stdout.write(Buffer.alloc(260_000, 0x61));
    stdout.write(emojiBytes.subarray(0, 1));
    stdout.write(emojiBytes.subarray(1));

    const wrappedLogs = mgr.getLogs(started.task.taskId, 201, wsRoot);
    expect(wrappedLogs.ok).toBe(true);
    if (wrappedLogs.ok) {
      expect(countReplacementChars(wrappedLogs.logs)).toBe(0);
      expect(hasLoneSurrogate(wrappedLogs.logs)).toBe(false);
      expect(wrappedLogs.logs.endsWith('🚀'.repeat(50))).toBe(true);
    }

    const fullWrapped = mgr.getLogs(started.task.taskId, 32_000, wsRoot);
    expect(fullWrapped.ok).toBe(true);
    if (fullWrapped.ok) {
      expect(fullWrapped.task.logBytes).toBe(262_144);
      expect(fullWrapped.logs).toBe('a'.repeat(30_000) + '🚀'.repeat(1000));
      expect(countReplacementChars(fullWrapped.logs)).toBe(0);
      expect(hasLoneSurrogate(fullWrapped.logs)).toBe(false);
    }

    child.emit('close', 0);
  });
});
