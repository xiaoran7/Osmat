import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodemodeExecutionResult, HarnessDecision, SessionTreeEntry } from '@osmat/protocol';
import {
  MAX_CHECKPOINT_CACHE_CHARS,
  dispatchWorkspaceOrCodemodeTool,
  verifyClaimReceipt,
} from '@osmat/harness';
import { createOsmatServer } from '../src/index.js';
import { describeInterruptError } from '../src/quickjs-interrupt.js';
import { executeQuickJsWasiCodemode } from '../src/quickjs-runner.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const TEST_DECISION: HarnessDecision = {
  requestedMode: 'auto',
  resolvedMode: 'pi-sovereign',
  executionPlane: 'hybrid-auto',
  recommendedEffort: 'medium',
  activeTools: ['codemode'],
  deferredTools: [],
  cacheStrategy: 'transcript-incremental-system',
  hashlineEnabled: true,
  selfCompactionEnabled: false,
  enabledGuards: ['read-before-write-lock', 'claim-receipt-verifier'],
  rationale: [],
};

describe('QuickJS workspace calls', () => {
  let workspace: NodeWorkspaceOperations;
  let file: string;

  beforeEach(async () => {
    workspace = new NodeWorkspaceOperations(await mkdtemp(join(tmpdir(), 'osmat-qjs-')));
    file = join(workspace.rootDir, 'a.txt');
    await writeFile(file, 'before\n');
  });

  afterEach(async () => {
    await rm(workspace.rootDir, { recursive: true, force: true, maxRetries: 3 });
  });

  it.each(['write_file', 'edit_file'])('cancels %s while its checkpoint pre-read is pending', async (tool) => {
    const controller = new AbortController();
    const original = workspace.readFile.bind(workspace);
    const write = vi.spyOn(workspace, 'writeFile');
    const edit = vi.spyOn(workspace, 'editFile');
    const checkpoint = vi.fn();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    workspace.readFile = async params => {
      const read = await original(params);
      if (params.forCheckpoint) {
        controller.abort(new Error('cancel during snapshot'));
        await gate;
      }
      return read;
    };
    const result = await executeQuickJsWasiCodemode(
      "await tools.read_file({path:'a.txt'}); return tools." + tool +
      "({path:'a.txt', content:'late', oldText:'before', newText:'late'});",
      { workspace, productionOnly: true, signal: controller.signal, hostHandlers: { onCheckpointCreated: checkpoint } },
    );
    release();
    await new Promise(resolve => setImmediate(resolve));
    expect(result).toMatchObject({ ok: false, interrupted: true, errorHint: expect.stringContaining('cancel during snapshot') });
    expect(result.journal.map(j => j.toolName)).toEqual(['read_file']);
    expect(write).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe('before\n');
  });

  it('retains completed write receipts when a parallel host call ignores its deadline', async () => {
    const checkpoint = vi.fn();
    const tokens = new Map<string, string>();
    let fetchSignal: AbortSignal | undefined;
    let execution!: CodemodeExecutionResult;
    const input = { code: `
        await tools.read_file({path:'a.txt'});
        return Promise.all([
          tools.web_fetch({url:'https://example.org/'}),
          tools.write_file({path:'./a.txt', content:'after\\n'}),
        ]);` };
    const outcome = await dispatchWorkspaceOrCodemodeTool({
      call: { id: 'cm', name: 'codemode', input, inputJson: JSON.stringify(input) },
      decision: TEST_DECISION, workspace, readTokensByPath: tokens,
      codemodeRunner: async (code, options) => {
        execution = await executeQuickJsWasiCodemode(code, {
          ...options, workspace, timeoutMs: 600,
          hostHandlers: {
            webFetch: ({ signal }) => {
              fetchSignal = signal;
              return new Promise(() => {});
            },
            onCheckpointCreated: checkpoint,
          },
        });
        return execution;
      },
    });
    expect(fetchSignal?.aborted).toBe(true);
    expect(execution).toMatchObject({ ok: false, interrupted: true, errorHint: expect.stringContaining('TimeoutError') });
    expect(execution.journal.map(j => j.seq)).toEqual([1, 3]);
    const diff = { additions: 1, deletions: 1 };
    expect(execution.journal[1]).toMatchObject({ toolName: 'write_file', diffStat: diff });
    expect(outcome).toMatchObject({ toolStatus: 'failed', modifiedPaths: ['a.txt'], diffStat: diff });
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(checkpoint.mock.calls[0]![0]).toMatchObject({ ...diff, filePath: 'a.txt', beforeContent: 'before\n', afterContent: 'after\n' });
    expect(await readFile(file, 'utf8')).toBe('after\n');
    expect(tokens.get('a.txt')).toBe((await workspace.readFile({ path: 'a.txt' })).readToken);
    const entries: SessionTreeEntry[] = [{
      id: 'cm', parentId: null, harnessMode: TEST_DECISION.resolvedMode, timestamp: new Date().toISOString(), kind: 'tool_result', toolName: 'codemode',
      toolStatus: outcome.toolStatus, content: outcome.content, diffStat: outcome.diffStat,
    }];
    expect(verifyClaimReceipt('已完成修改。', entries).passed).toBe(false);
  });

  it('checks cancellation at the workspace boundary after a write has been dispatched', async () => {
    const controller = new AbortController();
    const original = workspace.writeFile.bind(workspace);
    let finished!: ReturnType<typeof original>;
    workspace.writeFile = params => {
      controller.abort();
      finished = original(params);
      return finished;
    };
    const result = await executeQuickJsWasiCodemode(
      "await tools.read_file({path:'a.txt'}); return tools.write_file({path:'a.txt', content:'late'});",
      { workspace, productionOnly: true, signal: controller.signal },
    );
    expect(result.interrupted).toBe(true);
    expect((await finished).ok).toBe(false);
    expect(await readFile(file, 'utf8')).toBe('before\n');
  });

  it('requires verification after a completed delete even without a diff', () => {
    expect(verifyClaimReceipt('已完成修改。', [{
      id: 'del', parentId: null, harnessMode: TEST_DECISION.resolvedMode, timestamp: new Date().toISOString(),
      kind: 'tool_result', toolName: 'delete_file', toolStatus: 'completed',
    }]).passed).toBe(false);
  });

  it.each([true, false])('blocks unread overwrites and edits with productionOnly=%s', async productionOnly => {
    const prefix = productionOnly ? '' : 'workspace_';
    const run = await executeQuickJsWasiCodemode(
      "return [await tools." + prefix + "write_file({path:'a.txt',content:'lost'})," +
      "await tools." + prefix + "edit_file({path:'a.txt',oldText:'before',newText:'lost'})];",
      { workspace, productionOnly },
    );
    expect(run.ok).toBe(true);
    expect(JSON.parse(run.finalOutput)).toEqual(Array(2).fill(expect.objectContaining({
      ok: false, error: expect.stringContaining('read-before-write'),
    })));
    expect(run.journal.every(j => !j.diffStat)).toBe(true);
    expect(await readFile(file, 'utf8')).toBe('before\n');
  });

  it('replays a matching read, writes once and refreshes the token for the next edit', async () => {
    const write = vi.spyOn(workspace, 'writeFile');
    const checkpoint = vi.fn();
    const run = await executeQuickJsWasiCodemode(`
      await tools.workspace_read_file({path:'a.txt'});
      await tools.write_file({path:'a.txt', content:'next'});
      return tools.edit_file({path:'a.txt', oldText:'next', newText:'final'});
    `, { workspace, productionOnly: true, simulateCrashReplay: true, hostHandlers: { onCheckpointCreated: checkpoint } });
    expect(run.journal.map(j => j.replayedFromJournal)).toEqual([true, false, false]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(await readFile(file, 'utf8')).toBe('final');
  });

  it('reruns a safe call when nested arguments diverge between passes', async () => {
    const webFetch = vi.fn(async ({ url }: { url: string }) => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return { ok: true, url, content: url, contentType: 'text/plain', truncated: false };
    });
    const run = await executeQuickJsWasiCodemode(`
      const page = await tools.web_fetch({ url: 'https://example.org', meta: { tag: Date.now() } });
      return page.content;
    `, { workspace, productionOnly: true, simulateCrashReplay: true, hostHandlers: { webFetch } });
    expect(run.journal[0]?.replayedFromJournal).toBe(false);
    expect(webFetch).toHaveBeenCalledTimes(2);
  });

  it('caps text() output at 256 KiB UTF-8 bytes and 2048 entries with RangeError', async () => {
    const byteCap = await executeQuickJsWasiCodemode(
      'const chunk = "a".repeat(65536); for (let i = 0; i < 256; i++) text(chunk);',
    );
    expect(byteCap.ok).toBe(false);
    expect(byteCap.errorHint).toContain('RangeError');
    expect(Buffer.byteLength(byteCap.finalOutput, 'utf8')).toBeLessThan(256 * 1024);

    const utf8ByteCap = await executeQuickJsWasiCodemode(
      'const chunk = "中".repeat(30000); for (let i = 0; i < 4; i++) text(chunk);',
    );
    expect(utf8ByteCap.ok).toBe(false);
    expect(utf8ByteCap.errorHint).toContain('RangeError');

    const entryCap = await executeQuickJsWasiCodemode(
      'for (let i = 0; i < 2049; i++) text("x");',
    );
    expect(entryCap.ok).toBe(false);
    expect(entryCap.errorHint).toContain('RangeError');

    const withinCap = await executeQuickJsWasiCodemode(
      'for (let i = 0; i < 2048; i++) text("x");',
    );
    expect(withinCap.ok).toBe(true);
    expect(withinCap.finalOutput.split('\n')).toHaveLength(2048);
  });

  it('enforces immediate outboundCalls queue and 256 KiB argsJson caps in __osmatBridge', async () => {
    const readSpy = vi.spyOn(workspace, 'readFile');
    const queueCap = await executeQuickJsWasiCodemode(
      `const results = [];
       for (let i = 0; i < 6; i++) {
         try { await tools.read_file({ path: 'a.txt' }); results.push('ok'); }
         catch (e) { results.push(e.name + ':' + e.message); }
       }
       return results;`,
      { workspace, productionOnly: true, maxToolCalls: 2 },
    );
    expect(queueCap.ok).toBe(true);
    const statuses = JSON.parse(queueCap.finalOutput) as string[];
    expect(statuses.slice(0, 2)).toEqual(['ok', 'ok']);
    expect(statuses.slice(2).every(s => s.startsWith('RangeError:') && s.includes('max 2'))).toBe(true);
    expect(readSpy).toHaveBeenCalledTimes(2);

    const batchCap = await executeQuickJsWasiCodemode(
      'const ps = []; for (let i = 0; i < 20; i++) ps.push(tools.read_file({ path: "a.txt" })); return await Promise.all(ps);',
      { workspace, productionOnly: true, maxToolCalls: 3 },
    );
    expect(batchCap.ok).toBe(false);
    expect(batchCap.errorHint).toContain('RangeError');
    expect(batchCap.errorHint).toContain('max 3');
    expect(readSpy).toHaveBeenCalledTimes(2);

    const argsCap = await executeQuickJsWasiCodemode(
      'return await tools.read_file({ path: "a.txt", pad: "x".repeat(262145) });',
      { workspace, productionOnly: true },
    );
    expect(argsCap.ok).toBe(false);
    expect(argsCap.errorHint).toContain('RangeError');
    expect(readSpy).toHaveBeenCalledTimes(2);
  });

  it('round-trips all initialStore JSON value types via load() with deep-clone isolation', async () => {
    const run = await executeQuickJsWasiCodemode(
      `const obj1 = load('obj');
       obj1.nested.count = 999;
       const arr1 = load('arr');
       arr1.push('mutated');
       return {
         str: load('str'),
         num: load('num'),
         bool: load('bool'),
         nil: load('nil'),
         arr: load('arr'),
         obj: load('obj'),
         missing: load('missing') ?? null,
       };`,
      {
        initialStore: {
          str: 'hello world',
          num: 42.5,
          bool: true,
          nil: null,
          arr: [1, 'two', { three: 3 }],
          obj: { nested: { count: 1 }, flag: false },
        },
      },
    );
    expect(run.ok).toBe(true);
    expect(JSON.parse(run.finalOutput)).toEqual({
      str: 'hello world',
      num: 42.5,
      bool: true,
      nil: null,
      arr: [1, 'two', { three: 3 }],
      obj: { nested: { count: 1 }, flag: false },
      missing: null,
    });
  });

  it.each([
    ['null', 'null'],
    ['string', '"a.txt"'],
    ['number', '42'],
    ['boolean', 'true'],
    ['array', '["a.txt"]'],
  ])('rejects %s tool arguments with TypeError before invoking host handler', async (_label, argExpr) => {
    const readSpy = vi.spyOn(workspace, 'readFile');
    const uncaught = await executeQuickJsWasiCodemode(
      `return await tools.read_file(${argExpr});`,
      { workspace, productionOnly: true },
    );
    expect(uncaught.ok).toBe(false);
    expect(uncaught.errorHint).toBe('TypeError: Tool read_file arguments must be a plain object');
    expect(readSpy).not.toHaveBeenCalled();

    const caught = await executeQuickJsWasiCodemode(
      `try { await tools.read_file(${argExpr}); return null; }
       catch (e) { return { isTypeError: e instanceof TypeError, text: e.name + ': ' + e.message }; }`,
      { workspace, productionOnly: true },
    );
    expect(caught.ok).toBe(true);
    expect(JSON.parse(caught.finalOutput)).toEqual({
      isTypeError: true,
      text: 'TypeError: Tool read_file arguments must be a plain object',
    });
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('returns codemode checkpoints with persisted IDs, ENOENT existedBefore=false, and without onCheckpointCreated', async () => {
    let seq = 0;
    const withHook = await executeQuickJsWasiCodemode(`
      await tools.write_file({ path: 'created.txt', content: 'hello\\n' });
      await tools.read_file({ path: 'a.txt' });
      await tools.edit_file({ path: 'a.txt', oldText: 'before', newText: 'updated' });
      return 'done';
    `, {
      workspace,
      productionOnly: true,
      sessionId: 'sess-cm',
      hostHandlers: {
        onCheckpointCreated: (cp) => {
          seq += 1;
          cp.checkpointId = `persisted-cp-${seq}`;
        },
      },
    });
    expect(withHook.ok).toBe(true);
    expect(withHook.checkpoints).toHaveLength(2);
    expect(withHook.checkpoints?.[0]).toMatchObject({
      checkpointId: 'persisted-cp-1',
      filePath: 'created.txt',
      existedBefore: false,
      beforeContent: '',
      afterContent: 'hello\n',
    });
    expect(withHook.checkpoints?.[1]).toMatchObject({
      checkpointId: 'persisted-cp-2',
      filePath: 'a.txt',
      existedBefore: true,
      beforeContent: 'before\n',
      afterContent: 'updated\n',
    });

    const withoutHook = await executeQuickJsWasiCodemode(`
      await tools.read_file({ path: 'a.txt' });
      await tools.edit_file({ path: 'a.txt', oldText: 'updated', newText: 'final' });
      return 'ok';
    `, { workspace, productionOnly: true, sessionId: 'sess-no-hook' });
    expect(withoutHook.ok).toBe(true);
    expect(withoutHook.checkpoints).toHaveLength(1);
    expect(withoutHook.checkpoints?.[0]).toMatchObject({
      sessionId: 'sess-no-hook',
      filePath: 'a.txt',
      existedBefore: true,
      beforeContent: 'updated\n',
      afterContent: 'final\n',
    });
  });

  it('skips codemode checkpoints when pre-read is truncated or post-edit exceeds 8 MiB', async () => {
    const checkpoint = vi.fn();
    const originalRead = workspace.readFile.bind(workspace);
    let checkpointReadCount = 0;
    workspace.readFile = async (params) => {
      const res = await originalRead(params);
      if (params.forCheckpoint && params.path === 'a.txt') {
        checkpointReadCount += 1;
        // 1st forCheckpoint call: write_file pre-read is truncated (> 8 MiB)
        if (checkpointReadCount === 1) return { ...res, truncated: true };
        // 3rd forCheckpoint call: edit_file post-read exceeds MAX_CHECKPOINT_CACHE_CHARS even with truncated=false
        if (checkpointReadCount === 3) return { ...res, truncated: false, content: 'x'.repeat(MAX_CHECKPOINT_CACHE_CHARS + 1) };
      }
      return res;
    };

    const run = await executeQuickJsWasiCodemode(`
      await tools.read_file({ path: 'a.txt' });
      await tools.write_file({ path: 'a.txt', content: 'small-after\\n' });
      await tools.edit_file({ path: 'a.txt', oldText: 'small-after', newText: 'edited' });
      return 'ok';
    `, { workspace, productionOnly: true, hostHandlers: { onCheckpointCreated: checkpoint } });

    expect(run.ok).toBe(true);
    expect(checkpoint).not.toHaveBeenCalled();
    expect(run.checkpoints).toBeUndefined();
    expect(await readFile(file, 'utf8')).toBe('edited\n');
  });

  it('guards codemode write_file against non-ENOENT pre-read errors to prevent existedBefore=false rollback deletion', async () => {
    const checkpoint = vi.fn();
    const originalRead = workspace.readFile.bind(workspace);
    workspace.readFile = async (params) => {
      if (params.forCheckpoint && params.path === 'a.txt') {
        return {
          ok: false, path: 'a.txt', content: '', startLine: 1, endLine: 0, totalLines: 0,
          lineEnding: 'LF', truncated: false, error: 'EACCES: permission denied',
        };
      }
      return originalRead(params);
    };

    // Without a readToken, non-ENOENT pre-read must be treated as existing file and blocked by read-before-write-lock
    const blocked = await executeQuickJsWasiCodemode(
      "return await tools.write_file({ path: 'a.txt', content: 'blocked' });",
      { workspace, productionOnly: true, hostHandlers: { onCheckpointCreated: checkpoint } },
    );
    expect(blocked.ok).toBe(true);
    expect(JSON.parse(blocked.finalOutput)).toMatchObject({
      ok: false,
      error: expect.stringContaining('read-before-write-lock'),
    });
    expect(blocked.checkpoints).toBeUndefined();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe('before\n');

    // With a valid readToken, write succeeds but skips checkpointing instead of recording existedBefore=false
    const allowed = await executeQuickJsWasiCodemode(`
      await tools.read_file({ path: 'a.txt' });
      return await tools.write_file({ path: 'a.txt', content: 'after-non-enoent\\n' });
    `, { workspace, productionOnly: true, hostHandlers: { onCheckpointCreated: checkpoint } });
    expect(allowed.ok).toBe(true);
    expect(JSON.parse(allowed.finalOutput)).toMatchObject({ ok: true });
    expect(allowed.checkpoints).toBeUndefined();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe('after-non-enoent\n');
  });

  it('omits checkpoints and file snapshots from both top-level and result in POST /v1/codemode/run-custom HTTP responses', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-cm-http-data-'));
    const demoFile = join(workspace.rootDir, 'demo.txt');
    const beforeMarker = 'BEFORE_SNAPSHOT_MARKER_9911';
    const afterMarker = 'AFTER_SNAPSHOT_MARKER_2233';
    await writeFile(demoFile, `${'x'.repeat(120)}\n${beforeMarker}\n`);

    const hub = createOsmatServer({
      port: 0,
      workspaceDir: workspace.rootDir,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    try {
      const started = await hub.start(0, '127.0.0.1');
      const res = await fetch(`${started.url}/v1/codemode/run-custom`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: [
            "await tools.workspace_read_file({ path: 'demo.txt' });",
            `await tools.workspace_write_file({ path: 'demo.txt', content: '${afterMarker}\\n' });`,
            'return 0;',
          ].join('\n'),
        }),
      });
      expect(res.status).toBe(200);
      const rawText = await res.text();
      const body = JSON.parse(rawText) as {
        ok: boolean;
        finalOutput: string;
        checkpoints?: unknown;
        result?: { checkpoints?: unknown };
      };
      expect(body.ok).toBe(true);
      expect(body.finalOutput).toBe('0');
      expect(body.checkpoints).toBeUndefined();
      expect('checkpoints' in body).toBe(false);
      expect(body.result?.checkpoints).toBeUndefined();
      expect('checkpoints' in (body.result ?? {})).toBe(false);
      expect(rawText).not.toContain(beforeMarker);
      expect(rawText).not.toContain('beforeContent');
      expect(rawText).not.toContain('diffPatch');
      expect(await readFile(demoFile, 'utf8')).toBe(`${afterMarker}\n`);
    } finally {
      await hub.shutdown();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('aborts POST /v1/codemode/run-custom on HTTP client disconnect before subsequent workspace_write_file executes', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'osmat-cm-abort-data-'));
    const targetFile = join(workspace.rootDir, 'target.txt');
    await writeFile(targetFile, 'original\n');

    let markReadStarted!: () => void;
    const readStarted = new Promise<void>(resolve => { markReadStarted = resolve; });
    let releaseRead!: () => void;
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });

    const originalReadFile = NodeWorkspaceOperations.prototype.readFile;
    const readSpy = vi.spyOn(NodeWorkspaceOperations.prototype, 'readFile').mockImplementation(async function (this: NodeWorkspaceOperations, params) {
      const res = await originalReadFile.call(this, params);
      if (params.path === 'target.txt' && !params.forCheckpoint) {
        markReadStarted();
        await readGate;
      }
      return res;
    });
    const writeSpy = vi.spyOn(NodeWorkspaceOperations.prototype, 'writeFile');

    const hub = createOsmatServer({
      port: 0,
      workspaceDir: workspace.rootDir,
      dataDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    try {
      const started = await hub.start(0, '127.0.0.1');
      const clientAbort = new AbortController();
      const pendingFetch = fetch(`${started.url}/v1/codemode/run-custom`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: clientAbort.signal,
        body: JSON.stringify({
          timeoutMs: 5_000,
          code: [
            "await tools.workspace_read_file({ path: 'target.txt' });",
            "await tools.workspace_write_file({ path: 'target.txt', content: 'overwritten\\n' });",
            'return "written";',
          ].join('\n'),
        }),
      });

      await readStarted;
      clientAbort.abort();
      await expect(pendingFetch).rejects.toThrow();
      await new Promise(resolve => setTimeout(resolve, 40));
      releaseRead();
      await new Promise(resolve => setTimeout(resolve, 60));

      expect(writeSpy).not.toHaveBeenCalled();
      expect(await readFile(targetFile, 'utf8')).toBe('original\n');
    } finally {
      releaseRead();
      readSpy.mockRestore();
      writeSpy.mockRestore();
      await hub.shutdown();
      await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('keeps application errors containing interrupted distinct from an actual timeout', async () => {
    const result = await executeQuickJsWasiCodemode('throw new Error("uninterrupted playback");');
    expect(result).toMatchObject({
      ok: false, interrupted: false, errorHint: expect.stringContaining('uninterrupted playback'),
    });
  });

  it('classifies synchronous infinite loop timeouts as TimeoutError instead of InternalError: interrupted', async () => {
    const res = await executeQuickJsWasiCodemode('while (true) {}', { timeoutMs: 60 });
    expect(res.ok).toBe(false);
    expect(res.interrupted).toBe(true);
    expect(res.errorHint).toContain('TimeoutError');
    expect(res.errorHint).not.toContain('InternalError: interrupted');
  });

  it('preserves caller AbortSignal reasons instead of reporting TimeoutError', async () => {
    const customAbort = new AbortController();
    const webFetch = vi.fn(async () => {
      customAbort.abort(new Error('caller cancelled run'));
      return { ok: true, url: 'https://example.org', content: 'x', contentType: 'text/plain', truncated: false };
    });
    const customRes = await executeQuickJsWasiCodemode(
      "await tools.web_fetch({ url: 'https://example.org' }); return 'done';",
      { workspace, productionOnly: true, signal: customAbort.signal, timeoutMs: 3_000, hostHandlers: { webFetch } },
    );
    expect(customRes.ok).toBe(false);
    expect(customRes.interrupted).toBe(true);
    expect(customRes.errorHint).toBe('Error: caller cancelled run');
    expect(customRes.errorHint).not.toContain('TimeoutError');

    const bareAbort = new AbortController();
    bareAbort.abort();
    const bareRes = await executeQuickJsWasiCodemode('return 1;', { signal: bareAbort.signal, timeoutMs: 3_000 });
    expect(bareRes.ok).toBe(false);
    expect(bareRes.interrupted).toBe(true);
    expect(bareRes.errorHint).toMatch(/^AbortError:/);
    expect(bareRes.errorHint).not.toContain('TimeoutError');

    const stringAbort = new AbortController();
    stringAbort.abort('client_disconnected');
    const stringRes = await executeQuickJsWasiCodemode('return 1;', { signal: stringAbort.signal, timeoutMs: 3_000 });
    expect(stringRes.ok).toBe(false);
    expect(stringRes.interrupted).toBe(true);
    expect(stringRes.errorHint).toBe('AbortError: client_disconnected');

    expect(describeInterruptError(stringAbort.signal, 120, 'QuickJS microtask loop interrupted after 50 jobs')).toBe('AbortError: client_disconnected');
    expect(describeInterruptError(undefined, 120, 'QuickJS microtask loop interrupted after 50 jobs')).toBe('TimeoutError: QuickJS microtask loop interrupted after 50 jobs (120ms budget)');
  });

  it('skips the second simulateCrashReplay pass when the dry pass fails or is aborted', async () => {
    const failingFetch = vi.fn(async () => ({
      ok: true, url: 'https://example.org', content: 'ok', contentType: 'text/plain', truncated: false,
    }));
    const failedDry = await executeQuickJsWasiCodemode(
      "await tools.web_fetch({ url: 'https://example.org' }); throw new Error('dry pass boom');",
      { workspace, productionOnly: true, simulateCrashReplay: true, hostHandlers: { webFetch: failingFetch } },
    );
    expect(failedDry.ok).toBe(false);
    expect(failedDry.interrupted).toBe(false);
    expect(failedDry.errorHint).toContain('dry pass boom');
    expect(failingFetch).toHaveBeenCalledTimes(1);

    const abortController = new AbortController();
    const abortingFetch = vi.fn(async () => {
      abortController.abort(new Error('dry pass aborted'));
      return { ok: true, url: 'https://example.org', content: 'ok', contentType: 'text/plain', truncated: false };
    });
    const abortedDry = await executeQuickJsWasiCodemode(
      "await tools.web_fetch({ url: 'https://example.org' }); return 'unreachable';",
      { workspace, productionOnly: true, simulateCrashReplay: true, signal: abortController.signal, hostHandlers: { webFetch: abortingFetch } },
    );
    expect(abortedDry.ok).toBe(false);
    expect(abortedDry.interrupted).toBe(true);
    expect(abortedDry.errorHint).toBe('Error: dry pass aborted');
    expect(abortingFetch).toHaveBeenCalledTimes(1);
  });
});
