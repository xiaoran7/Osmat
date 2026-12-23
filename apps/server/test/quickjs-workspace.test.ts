import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodemodeExecutionResult, HarnessDecision, SessionTreeEntry } from '@osmat/protocol';
import {
  dispatchWorkspaceOrCodemodeTool,
  verifyClaimReceipt,
} from '@osmat/harness';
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
});
