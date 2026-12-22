import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessDecision, SessionTreeEntry } from '@osmat/protocol';
import {
  dispatchWorkspaceOrCodemodeTool,
  verifyClaimReceipt,
} from '@osmat/harness';
import { executeQuickJsWasiCodemode } from '../src/quickjs-runner.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const TEST_DECISION: HarnessDecision = {
  requestedMode: 'adaptive',
  resolvedMode: 'omo-frontier',
  executionPlane: 'desktop-hub',
  strengthScore: 0.72,
  strengthSource: 'registry-prior',
  complexityScore: 0.65,
  hashlineEnabled: true,
  selfCompactionEnabled: false,
  enabledGuards: ['read-before-write-lock', 'claim-receipt-verifier'],
  reasoning: 'test decision',
};

describe('QuickJS runner hardening: deadlines, token guards, claim receipts, and safe replay', () => {
  it('aborts an 800ms host web_fetch call within 200ms on timeoutMs: 150 and forwards AbortSignal', async () => {
    const wsDir = await makeTempDir('osmat-qjs-timeout-');
    const ws = new NodeWorkspaceOperations(wsDir);
    // Warm up snapshot template once so cold WASM compile does not skew timing
    await executeQuickJsWasiCodemode('return 1;', { workspace: ws, productionOnly: true });

    let receivedSignal: AbortSignal | undefined;
    const t0 = performance.now();
    const res = await executeQuickJsWasiCodemode(
      `return await tools.web_fetch({ url: 'https://example.com/slow' });`,
      {
        workspace: ws,
        productionOnly: true,
        timeoutMs: 150,
        hostHandlers: {
          webFetch: ({ url, signal }) =>
            new Promise((resolve) => {
              receivedSignal = signal;
              const timer = setTimeout(() => {
                resolve({ ok: true, url, content: 'too late', contentType: 'text/plain', truncated: false });
              }, 800);
              signal?.addEventListener('abort', () => {
                clearTimeout(timer);
                resolve({ ok: false, url, error: 'aborted' });
              }, { once: true });
            }),
        },
      },
    );
    const elapsed = performance.now() - t0;

    expect(res.ok).toBe(false);
    expect(res.interrupted).toBe(true);
    expect(elapsed).toBeLessThan(200);
    expect(receivedSignal?.aborted).toBe(true);
  });

  it('aborts an 800ms host web_fetch call within 200ms when options.signal fires at 80ms', async () => {
    const wsDir = await makeTempDir('osmat-qjs-abort-');
    const ws = new NodeWorkspaceOperations(wsDir);
    await executeQuickJsWasiCodemode('return 1;', { workspace: ws, productionOnly: true });

    const ac = new AbortController();
    const abortTimer = setTimeout(() => ac.abort(new Error('user cancelled')), 80);
    let receivedSignal: AbortSignal | undefined;

    const t0 = performance.now();
    try {
      const res = await executeQuickJsWasiCodemode(
        `return await tools.web_fetch({ url: 'https://example.com/slow-abort' });`,
        {
          workspace: ws,
          productionOnly: true,
          timeoutMs: 2_000,
          signal: ac.signal,
          hostHandlers: {
            webFetch: ({ url, signal }) =>
              new Promise((resolve) => {
                receivedSignal = signal;
                const timer = setTimeout(() => {
                  resolve({ ok: true, url, content: 'too late', contentType: 'text/plain', truncated: false });
                }, 800);
                signal?.addEventListener('abort', () => {
                  clearTimeout(timer);
                  resolve({ ok: false, url, error: 'aborted' });
                }, { once: true });
              }),
          },
        },
      );
      const elapsed = performance.now() - t0;

      expect(res.ok).toBe(false);
      expect(res.interrupted).toBe(true);
      expect(elapsed).toBeLessThan(200);
      expect(receivedSignal?.aborted).toBe(true);
    } finally {
      clearTimeout(abortTimer);
    }
  });

  it('blocks codemode write_file and edit_file on unread existing files and leaves disk unchanged', async () => {
    const wsDir = await makeTempDir('osmat-qjs-rbw-');
    const filePath = join(wsDir, 'secret.txt');
    await writeFile(filePath, 'original-content\n', 'utf8');
    const ws = new NodeWorkspaceOperations(wsDir);

    // productionOnly write_file on unread existing file
    const prodWrite = await executeQuickJsWasiCodemode(
      `return await tools.write_file({ path: 'secret.txt', content: 'overwritten' });`,
      { workspace: ws, productionOnly: true },
    );
    expect(prodWrite.ok).toBe(true);
    const prodWriteOut = JSON.parse(prodWrite.finalOutput) as { ok: boolean; error?: string };
    expect(prodWriteOut.ok).toBe(false);
    expect(prodWriteOut.error).toMatch(/read_file|read-before-write/i);
    expect(await readFile(filePath, 'utf8')).toBe('original-content\n');

    // productionOnly edit_file on unread existing file
    const prodEdit = await executeQuickJsWasiCodemode(
      `return await tools.edit_file({ path: 'secret.txt', oldText: 'original-content', newText: 'hacked' });`,
      { workspace: ws, productionOnly: true },
    );
    expect(prodEdit.ok).toBe(true);
    const prodEditOut = JSON.parse(prodEdit.finalOutput) as { ok: boolean; error?: string };
    expect(prodEditOut.ok).toBe(false);
    expect(prodEditOut.error).toMatch(/read_file|read-before-write/i);
    expect(await readFile(filePath, 'utf8')).toBe('original-content\n');

    // default (non-productionOnly) workspace_write_file & workspace_edit_file on unread existing file
    const defaultWrite = await executeQuickJsWasiCodemode(
      `return await tools.workspace_write_file({ path: 'secret.txt', content: 'overwritten-2' });`,
      { workspace: ws },
    );
    const defaultWriteOut = JSON.parse(defaultWrite.finalOutput) as { ok: boolean; error?: string };
    expect(defaultWriteOut.ok).toBe(false);
    expect(defaultWriteOut.error).toMatch(/read_file|read-before-write/i);
    expect(await readFile(filePath, 'utf8')).toBe('original-content\n');
  });

  it('allows read_file then write_file in codemode, records diffStat, and enforces verifyClaimReceipt', async () => {
    const wsDir = await makeTempDir('osmat-qjs-receipt-');
    await writeFile(join(wsDir, 'app.ts'), 'export const v = 1;\n', 'utf8');
    const ws = new NodeWorkspaceOperations(wsDir);
    const readTokensByPath = new Map<string, string>();

    const codemodeRunner = (code: string, cmOpts?: Parameters<typeof executeQuickJsWasiCodemode>[1]) =>
      executeQuickJsWasiCodemode(code, { ...cmOpts, workspace: ws, productionOnly: true });

    // Read-only codemode script must NOT attach diffStat and must NOT block verifyClaimReceipt
    const roOutcome = await dispatchWorkspaceOrCodemodeTool({
      call: {
        id: 'tc_ro',
        name: 'codemode',
        input: { code: `const r = await tools.read_file({ path: 'app.ts' }); return r.content;` },
      },
      decision: TEST_DECISION,
      workspace: ws,
      codemodeRunner,
      readTokensByPath,
    });
    expect(roOutcome.isError).toBe(false);
    expect(roOutcome.diffStat).toBeUndefined();
    expect(readTokensByPath.has('app.ts')).toBe(true);

    const roEntries: SessionTreeEntry[] = [
      { id: 'e1', kind: 'tool_result', timestamp: new Date().toISOString(), toolName: 'codemode', toolStatus: 'completed', content: roOutcome.content },
    ];
    expect(verifyClaimReceipt('已完成修改。', roEntries).passed).toBe(true);

    // Mutating codemode script (read_file -> write_file) succeeds, updates readTokensByPath, and attaches diffStat
    const mutOutcome = await dispatchWorkspaceOrCodemodeTool({
      call: {
        id: 'tc_mut',
        name: 'codemode',
        input: {
          code: [
            `await tools.read_file({ path: 'app.ts' });`,
            `const w = await tools.write_file({ path: 'app.ts', content: 'export const v = 2;\\n' });`,
            `return w;`,
          ].join('\n'),
        },
      },
      decision: TEST_DECISION,
      workspace: ws,
      codemodeRunner,
      readTokensByPath,
    });
    expect(mutOutcome.isError).toBe(false);
    expect(mutOutcome.diffStat).toBeDefined();
    expect(mutOutcome.diffStat!.additions).toBeGreaterThan(0);
    expect(await readFile(join(wsDir, 'app.ts'), 'utf8')).toBe('export const v = 2;\n');

    const mutEntries: SessionTreeEntry[] = [
      {
        id: 'e2',
        kind: 'tool_result',
        timestamp: new Date().toISOString(),
        toolName: 'codemode',
        toolStatus: 'completed',
        diffStat: mutOutcome.diffStat,
        content: mutOutcome.content,
      },
    ];
    expect(verifyClaimReceipt('Fix complete, all tests passed.', mutEntries).passed).toBe(false);

    // After a passing verification command, verifyClaimReceipt passes
    const verifiedEntries: SessionTreeEntry[] = [
      ...mutEntries,
      { id: 'e3', kind: 'tool_call', timestamp: new Date().toISOString(), toolName: 'exec_shell', toolInput: { command: 'npm test' } },
      { id: 'e4', kind: 'tool_result', timestamp: new Date().toISOString(), toolName: 'exec_shell', toolStatus: 'completed', content: 'exitCode=0\nall passed' },
    ];
    expect(verifyClaimReceipt('Fix complete, all tests passed.', verifiedEntries).passed).toBe(true);
  });

  it('requires post-mutation verification after delete_file in verifyClaimReceipt', () => {
    const delEntries: SessionTreeEntry[] = [
      { id: 'd1', kind: 'tool_call', timestamp: new Date().toISOString(), toolName: 'delete_file', toolInput: { path: 'old.ts' } },
      { id: 'd2', kind: 'tool_result', timestamp: new Date().toISOString(), toolName: 'delete_file', toolStatus: 'completed', content: '{"ok":true,"deleted":true}' },
    ];
    expect(verifyClaimReceipt('已完成清理，构建成功。', delEntries).passed).toBe(false);

    const verifiedDelEntries: SessionTreeEntry[] = [
      ...delEntries,
      { id: 'd3', kind: 'tool_call', timestamp: new Date().toISOString(), toolName: 'exec_shell', toolInput: { command: 'npm run build' } },
      { id: 'd4', kind: 'tool_result', timestamp: new Date().toISOString(), toolName: 'exec_shell', toolStatus: 'completed', content: 'exitCode=0' },
    ];
    expect(verifyClaimReceipt('已完成清理，构建成功。', verifiedDelEntries).passed).toBe(true);
  });

  it('re-executes live when arguments change under simulateCrashReplay and runs mutating tools at most once', async () => {
    const wsDir = await makeTempDir('osmat-qjs-replay-');
    await writeFile(join(wsDir, 'target.txt'), 'v0\n', 'utf8');
    const ws = new NodeWorkspaceOperations(wsDir);

    // 1) Changing arguments between passes must NOT return stale cached result
    let fetchCalls = 0;
    const seenUrls: string[] = [];
    let passCounter = 0;
    const resArgs = await executeQuickJsWasiCodemode(
      [
        // First tool returns a counter-dependent URL token; second tool uses that dynamic URL
        `const first = await tools.web_fetch({ url: 'https://example.com/seed' });`,
        `const second = await tools.web_fetch({ url: 'https://example.com/item/' + first.content });`,
        `return { first: first.content, second: second.content };`,
      ].join('\n'),
      {
        workspace: ws,
        productionOnly: true,
        simulateCrashReplay: true,
        hostHandlers: {
          webFetch: async ({ url }) => {
            fetchCalls += 1;
            seenUrls.push(url);
            if (url === 'https://example.com/seed') {
              passCounter += 1;
              return { ok: true, url, content: `run-${passCounter}`, contentType: 'text/plain', truncated: false };
            }
            return { ok: true, url, content: `body-for-${url}`, contentType: 'text/plain', truncated: false };
          },
        },
      },
    );
    expect(resArgs.ok).toBe(true);
    // seq 1 ('/seed') is replayed from dry pass ('run-1'), seq 2 ('/item/run-1') executes live on replay pass.
    // Now test explicit arg divergence on seq 1 using Date.now() (snapshot-restored Math.random() shares PRNG seed)
    let dynamicCalls = 0;
    const dynamicRes = await executeQuickJsWasiCodemode(
      [
        `const tag = String(Date.now());`,
        `const r1 = await tools.web_fetch({ url: 'https://example.com/' + tag });`,
        `const r2 = await tools.web_fetch({ url: 'https://example.com/fixed' });`,
        `return { tag, r1Content: r1.content, r2Content: r2.content };`,
      ].join('\n'),
      {
        workspace: ws,
        productionOnly: true,
        simulateCrashReplay: true,
        hostHandlers: {
          webFetch: async ({ url }) => {
            dynamicCalls += 1;
            await new Promise((r) => setTimeout(r, 15));
            return { ok: true, url, content: `live:${url}`, contentType: 'text/plain', truncated: false };
          },
        },
      },
    );
    expect(dynamicRes.ok).toBe(true);
    const dynamicOut = JSON.parse(dynamicRes.finalOutput) as { tag: string; r1Content: string; r2Content: string };
    // Because tag changed between dry pass and replay pass, r1 MUST match the replay pass's tag (live execution, not stale cache)!
    expect(dynamicOut.r1Content).toBe(`live:https://example.com/${dynamicOut.tag}`);
    expect(dynamicRes.journal[0]?.replayedFromJournal).toBe(false);
    expect(dynamicCalls).toBe(4); // 2 dry + 2 live replay (seq 1 arg mismatch, seq 2 beyond checkpoint limit)
    expect(fetchCalls).toBeGreaterThanOrEqual(2);
    expect(seenUrls.length).toBeGreaterThanOrEqual(2);

    // 2) Mutating tools (write_file) must NEVER execute during dry pass and must run at most once total
    let writeCount = 0;
    const origWriteFile = ws.writeFile.bind(ws);
    ws.writeFile = async (p) => {
      writeCount += 1;
      return origWriteFile(p);
    };

    const replayWrite = await executeQuickJsWasiCodemode(
      [
        `const rd = await tools.read_file({ path: 'target.txt' });`,
        `const wr = await tools.write_file({ path: 'target.txt', content: rd.content + 'v1\\n' });`,
        `return { ok: wr.ok };`,
      ].join('\n'),
      {
        workspace: ws,
        productionOnly: true,
        simulateCrashReplay: true,
      },
    );
    expect(replayWrite.ok).toBe(true);
    expect(JSON.parse(replayWrite.finalOutput)).toEqual({ ok: true });
    expect(writeCount).toBe(1);
    expect(await readFile(join(wsDir, 'target.txt'), 'utf8')).toBe('v0\nv1\n');
    expect(replayWrite.journal[0]?.replayedFromJournal).toBe(true);
    expect(replayWrite.journal[1]?.replayedFromJournal).toBe(false);
  });
});
