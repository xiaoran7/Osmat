/**
 * End-to-end multi-turn SSE checkpoint ID uniqueness and targeted rollback regression tests.
 * Author: Tanner
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FileCheckpointRecord, RunStreamSseEvent, WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';

function parseSseFrames(rawSse: string): Array<{ event: string; data: RunStreamSseEvent & Record<string, unknown> }> {
  const frames: Array<{ event: string; data: RunStreamSseEvent & Record<string, unknown> }> = [];
  for (const block of rawSse.split('\n\n')) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const evLine = lines.find((l) => l.startsWith('event:'));
    const dataLine = lines.find((l) => l.startsWith('data:'));
    if (evLine && dataLine) {
      frames.push({
        event: evLine.slice('event:'.length).trim(),
        data: JSON.parse(dataLine.slice('data:'.length).trim()) as RunStreamSseEvent & Record<string, unknown>,
      });
    }
  }
  return frames;
}

const jsonHeaders = { 'Content-Type': 'application/json' };
const emptyUsage = { inputTokens: 60, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 };

describe('@osmat/server multi-turn SSE checkpoint IDs and rollback', () => {
  const activeServers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) await activeServers.pop()!.shutdown();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('assigns distinct checkpoint IDs across two SSE turns in one session and rolls back only Turn 2 file', async () => {
    const dataDir = await makeDir('osmat-cp-mt-data-');
    const workspaceDir = await makeDir('osmat-cp-mt-ws-');
    mkdirSync(join(workspaceDir, 'src'), { recursive: true });
    const fileA = join(workspaceDir, 'src/a.ts');
    const fileB = join(workspaceDir, 'src/b.ts');
    writeFileSync(fileA, 'export const a = "original";\n', 'utf8');
    writeFileSync(fileB, 'export const b = "original";\n', 'utf8');

    let activeFile: 'src/a.ts' | 'src/b.ts' = 'src/a.ts';
    let didWriteInRun = false;

    const streamOverride = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      if (!didWriteInRun) {
        didWriteInRun = true;
        const content = activeFile === 'src/a.ts' ? 'export const a = "modified-turn-1";\n' : 'export const b = "modified-turn-2";\n';
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'tool_use',
          text: '',
          thinking: '',
          toolCalls: [{ id: `tc_${activeFile}`, name: 'write_file', inputJson: '{}', input: { path: activeFile, content } }],
          resolvedModel: req.model.id,
          resolvedProvider: 'anthropic',
          ttftMs: 8,
          usage: emptyUsage,
        };
      }
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'end_turn',
        text: `Updated ${activeFile}`,
        thinking: '',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: 'anthropic',
        ttftMs: 8,
        usage: emptyUsage,
      };
    };

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true, streamTurnOverride: streamOverride });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const sessionId = 'sess-repro-01';

    // Turn 1: modify src/a.ts
    activeFile = 'src/a.ts';
    didWriteInRun = false;
    const res1 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ sessionId, modelId: 'anthropic/claude-opus-4-6', prompt: 'Modify src/a.ts', harnessMode: 'pi-sovereign' }),
    });
    expect(res1.status).toBe(200);
    const frames1 = parseSseFrames(await res1.text());
    const cpEvent1 = frames1.find((f) => f.event === 'checkpoint_created')?.data.checkpoint as FileCheckpointRecord | undefined;
    expect(cpEvent1).toBeDefined();
    expect(cpEvent1?.filePath).toBe('src/a.ts');

    // Turn 2: modify src/b.ts in the same session
    activeFile = 'src/b.ts';
    didWriteInRun = false;
    const res2 = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ sessionId, modelId: 'anthropic/claude-opus-4-6', prompt: 'Modify src/b.ts', harnessMode: 'pi-sovereign' }),
    });
    expect(res2.status).toBe(200);
    const frames2 = parseSseFrames(await res2.text());
    const cpEvent2 = frames2.find((f) => f.event === 'checkpoint_created')?.data.checkpoint as FileCheckpointRecord | undefined;
    expect(cpEvent2).toBeDefined();
    expect(cpEvent2?.filePath).toBe('src/b.ts');

    // Streamed IDs must be distinct and match persisted store records exactly
    expect(cpEvent1!.checkpointId).not.toBe(cpEvent2!.checkpointId);

    const { checkpoints } = (await (await fetch(`${url}/v1/checkpoints?sessionId=${sessionId}`)).json()) as {
      checkpoints: FileCheckpointRecord[];
    };
    expect(checkpoints).toHaveLength(2);
    const storedIds = new Set(checkpoints.map((c) => c.checkpointId));
    expect(storedIds.has(cpEvent1!.checkpointId)).toBe(true);
    expect(storedIds.has(cpEvent2!.checkpointId)).toBe(true);

    // Roll back Turn 2 using the exact checkpointId streamed to the client
    const rbRes = await fetch(`${url}/v1/checkpoints/${encodeURIComponent(cpEvent2!.checkpointId)}/rollback`, { method: 'POST' });
    expect(rbRes.status).toBe(200);
    const rbBody = (await rbRes.json()) as { ok: boolean; checkpoint: FileCheckpointRecord };
    expect(rbBody.ok).toBe(true);
    expect(rbBody.checkpoint.filePath).toBe('src/b.ts');
    expect(rbBody.checkpoint.rolledBack).toBe(true);

    // Only src/b.ts is reverted; src/a.ts remains modified from Turn 1
    expect(readFileSync(fileB, 'utf8')).toBe('export const b = "original";\n');
    expect(readFileSync(fileA, 'utf8')).toBe('export const a = "modified-turn-1";\n');
  });

  it('streams the deduplicated canonical checkpointId when ProductStore.addCheckpoint resolves an ID collision', async () => {
    const dataDir = await makeDir('osmat-cp-dedup-data-');
    const workspaceDir = await makeDir('osmat-cp-dedup-ws-');
    mkdirSync(join(workspaceDir, 'src'), { recursive: true });
    const fileC = join(workspaceDir, 'src/c.ts');
    writeFileSync(fileC, 'export const c = 0;\n', 'utf8');

    let didWrite = false;
    const streamOverride = async (req: WireTurnRequest): Promise<WireTurnResult> => {
      if (!didWrite) {
        didWrite = true;
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'tool_use',
          text: '',
          thinking: '',
          toolCalls: [{ id: 'tc_c', name: 'write_file', inputJson: '{}', input: { path: 'src/c.ts', content: 'export const c = 1;\n' } }],
          resolvedModel: req.model.id,
          resolvedProvider: 'anthropic',
          ttftMs: 5,
          usage: emptyUsage,
        };
      }
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'end_turn',
        text: 'Updated src/c.ts',
        thinking: '',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: 'anthropic',
        ttftMs: 5,
        usage: emptyUsage,
      };
    };

    const srv = createOsmatServer({ port: 0, dataDir, workspaceDir, skipAdbProbe: true, streamTurnOverride: streamOverride });
    activeServers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');

    const sessionId = 'sess-dedup-01';
    const fixedRunId = 'run-dup999';
    const collidingId = `${sessionId}-dup999-cp-01`;

    // Pre-seed the colliding ID in ProductStore (simulating a pre-existing checkpoint after restart)
    srv.productStore.addCheckpoint({
      checkpointId: collidingId,
      sessionId,
      workspacePath: srv.workspace.rootDir,
      filePath: 'src/other.ts',
      existedBefore: true,
      beforeContent: 'old',
      afterContent: 'new',
      additions: 1,
      deletions: 1,
      diffPatch: '',
      createdAt: '2026-12-24T00:00:00.000Z',
      rolledBack: false,
    });

    // Force the runtime to reuse fixedRunId by intercepting registerRunId via clientRunId if supported,
    // or verify directly via productStore.addCheckpoint return value propagation on a colliding ID:
    const res = await fetch(`${url}/v1/runs/stream`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ sessionId, runId: fixedRunId, modelId: 'anthropic/claude-opus-4-6', prompt: 'Update src/c.ts', harnessMode: 'pi-sovereign' }),
    });
    expect(res.status).toBe(200);
    const frames = parseSseFrames(await res.text());
    const cpEvent = frames.find((f) => f.event === 'checkpoint_created')?.data.checkpoint as FileCheckpointRecord | undefined;
    expect(cpEvent).toBeDefined();
    expect(cpEvent!.filePath).toBe('src/c.ts');

    // The streamed checkpoint ID must exist in GET /v1/checkpoints and match the src/c.ts record
    const { checkpoints } = (await (await fetch(`${url}/v1/checkpoints?sessionId=${sessionId}`)).json()) as {
      checkpoints: FileCheckpointRecord[];
    };
    const storedForC = checkpoints.find((c) => c.filePath === 'src/c.ts');
    expect(storedForC).toBeDefined();
    expect(cpEvent!.checkpointId).toBe(storedForC!.checkpointId);
    expect(cpEvent!.checkpointId).not.toBe(collidingId);
    expect(cpEvent!.checkpointId).toMatch(/^sess-dedup-01-cp-02-[0-9a-f]{4}$/);

    const rbRes = await fetch(`${url}/v1/checkpoints/${encodeURIComponent(cpEvent!.checkpointId)}/rollback`, { method: 'POST' });
    expect(rbRes.status).toBe(200);
    expect(readFileSync(fileC, 'utf8')).toBe('export const c = 0;\n');
  });
});
