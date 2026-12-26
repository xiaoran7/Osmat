import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dispatchWorkspaceOrCodemodeTool } from '@osmat/harness';
import type { HarnessDecision } from '@osmat/protocol';
import { createOsmatServer } from '../src/index.js';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';
import { executeQuickJsWasiCodemode } from '../src/quickjs-runner.js';

const limit = 50 * 1024;
const path = 'long.txt';
const decision: HarnessDecision = {
  requestedMode: 'auto', resolvedMode: 'pi-sovereign', executionPlane: 'hybrid-auto',
  recommendedEffort: 'medium', activeTools: ['read_file'], deferredTools: [],
  cacheStrategy: 'transcript-incremental-system', hashlineEnabled: true,
  selfCompactionEnabled: false, enabledGuards: [], rationale: [],
};

describe('read_file byte pagination within a long UTF-8 line', () => {
  let workspace: NodeWorkspaceOperations;
  beforeEach(async () => {
    workspace = new NodeWorkspaceOperations(await mkdtemp(join(tmpdir(), 'osmat-line-')));
  });
  afterEach(async () => {
    await rm(workspace.rootDir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('exposes the missing tail and never caches a continuation as the whole file', async () => {
    const json = JSON.stringify({ value: 'x'.repeat(60 * 1024) });
    await writeFile(join(workspace.rootDir, path), json);
    const cache = new Map([[path, 'stale']]);
    const read = (input: Record<string, unknown>) => dispatchWorkspaceOrCodemodeTool({
      call: { name: 'read_file', id: 'r', input, inputJson: JSON.stringify(input) },
      decision, workspace, readTokensByPath: new Map(), lastKnownContentByPath: cache,
    });
    const first = await read({ path });
    expect(first.content).toContain('offsetLine=1, offsetByte=51200');
    expect(first.content).not.toMatch(/1#[a-z]{2}\|/i);
    expect(cache.has(path)).toBe(false);
    const tail = await read({ path, offsetLine: 1, offsetByte: limit });
    expect(tail.content).toContain(json.slice(limit));
    expect(tail.content).not.toContain('[Truncated');
    expect(tail.content).not.toMatch(/1#[a-z]{2}\|/i);
    expect(cache.has(path)).toBe(false);
    const checkpoint = await workspace.readFile({ path, forCheckpoint: true });
    expect(checkpoint.content).toBe(json);
    expect(checkpoint.truncated).toBe(false);
  });

  it('resumes on complete code points before continuing to the next CRLF line', async () => {
    const line = 'a'.repeat(limit - 1) + '中' + 'b'.repeat(limit - 5) + '😀end';
    await writeFile(join(workspace.rootDir, path), 'intro\r\n' + line + '\r\nlast');
    const first = await workspace.readFile({ path });
    expect(first).toMatchObject({ content: 'intro', nextOffsetLine: 2 });
    let offsetByte = 0;
    let actual = '';
    for (const next of [limit - 1, 2 * limit - 3, undefined]) {
      const page = await workspace.readFile({ path, offsetLine: 2, offsetByte, withHashlines: true });
      expect(page).toMatchObject({ ok: true, startLine: 2, endLine: 2, truncated: true, readToken: first.readToken });
      expect(page.hashlineFormatted).toBeUndefined();
      expect(page.nextOffsetByte).toBe(next);
      expect(page.nextOffsetLine).toBe(next === undefined ? 3 : undefined);
      expect(Buffer.byteLength(page.content)).toBeLessThanOrEqual(limit);
      actual += page.content;
      offsetByte = page.nextOffsetByte ?? 0;
    }
    expect(actual).toBe(line);
    expect((await workspace.readFile({ path, offsetLine: 3 })).content).toBe('last');
  });

  it('preserves the exact byte limit and rejects invalid byte offsets', async () => {
    const line = '😀'.repeat(limit / 4);
    await writeFile(join(workspace.rootDir, path), line);
    const whole = await workspace.readFile({ path, withHashlines: true });
    expect(whole.content).toBe(line);
    expect(whole.truncated).toBe(false);
    expect(whole.hashlineFormatted).toMatch(/^1#[a-z]{2}\|/i);
    for (const offsetByte of [-1, 1.5, 2, limit, limit + 1]) {
      const invalid = await workspace.readFile({ path, offsetByte });
      expect(invalid.ok).toBe(false);
      expect(invalid.error).toContain('offsetByte');
    }
  });

  it('accepts a line cursor via HTTP and rejects offsets inside a code point', async () => {
    const dir = workspace.rootDir;
    await writeFile(join(dir, path), 'x'.repeat(limit) + '😀tail');
    const server = createOsmatServer({ port: 0, dataDir: join(dir, 'data'), workspaceDir: dir, skipAdbProbe: true });
    try {
      const { url } = await server.start(0, '127.0.0.1');
      const read = (offsetByte: number) => fetch(url + '/v1/workspace/read', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, offsetLine: 1, offsetByte }),
      });
      expect(await (await read(limit)).json()).toMatchObject({ ok: true, content: '😀tail', truncated: false });
      const invalid = await read(limit + 1);
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ ok: false });
    } finally { await server.shutdown(); }
  });

  it('passes the byte cursor through the QuickJS workspace bridge', async () => {
    await writeFile(join(workspace.rootDir, path), 'x'.repeat(limit) + 'tail');
    const out = await executeQuickJsWasiCodemode(
      "const p = await tools.read_file({path:'long.txt'}); return (await tools.read_file({path:'long.txt',offsetLine:p.startLine,offsetByte:p.nextOffsetByte})).content;",
      { workspace, productionOnly: true },
    );
    expect(out.ok).toBe(true);
    expect(out.finalOutput).toBe('tail');
  });
});
