import { describe, expect, it } from 'vitest';
import type {
  AgentLoopEvent,
  FileCheckpointRecord,
  ModelDescriptor,
  OsmatDiyProfile,
  WireStreamFn,
  WireToolCall,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel, runAdaptiveAgentLoop } from '../src/index.js';

/**
 * Regression tests for run-scoped checkpoint IDs and canonical ID propagation
 * across direct tool calls and delegated subagents.
 * Author: Tanner
 */

const FRONTIER_MODEL: ModelDescriptor = {
  id: 'claude-opus-4.6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 97,
  tierReasons: ['frontier autonomy'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

function makeDiy(): OsmatDiyProfile {
  return {
    profileName: 'Checkpoint ID Test',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: false,
    enableHashlineOnWeakModels: false,
    customSystemPreamble: 'Maintain strict LF line endings.',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
  };
}

function createMemoryWorkspace(seed: Record<string, string> = {}): WorkspaceOperations {
  const files = new Map<string, string>(Object.entries(seed));
  let tokSeq = 0;

  return {
    rootDir: '/mock-workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, text]) => ({
        path,
        sizeBytes: text.length,
        updatedAt: '2026-12-24T00:00:00.000Z',
        lineCount: text.split('\n').length,
      }));
    },
    async readFile({ path }) {
      const content = files.get(path);
      if (content === undefined) {
        return {
          ok: false, path, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0,
          truncated: false, lineEnding: 'LF', readToken: '', error: `ENOENT: "${path}"`,
        };
      }
      const lines = content.split('\n');
      tokSeq += 1;
      return {
        ok: true, path, content, totalLines: lines.length, returnedLines: lines.length,
        startLine: 1, endLine: lines.length, truncated: false, lineEnding: 'LF', readToken: `rtok-${tokSeq}`,
      };
    },
    async writeFile({ path, content }) {
      const existed = files.has(path);
      files.set(path, content);
      tokSeq += 1;
      return { ok: true, path, bytesWritten: content.length, created: !existed, readToken: `rtok-${tokSeq}` };
    },
    async editFile() {
      return { ok: false, path: '', replacements: 0, error: 'unused in test' };
    },
    async deleteFile({ path }) {
      return { ok: files.delete(path), path };
    },
    async glob() {
      return { ok: true, pattern: '*', matches: Array.from(files.keys()), truncated: false };
    },
    async grep() {
      return { ok: true, query: '', matches: [], truncated: false };
    },
    async execShell() {
      return { ok: true, exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false, truncated: false };
    },
  };
}

function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, inputJson: JSON.stringify(input), input };
}

function toolTurn(toolCalls: WireToolCall[]): WireTurnResult {
  return {
    ok: true,
    protocolUsed: 'anthropic-messages',
    stopReason: 'tool_use',
    text: '',
    thinking: '',
    toolCalls,
    resolvedModel: FRONTIER_MODEL.id,
    resolvedProvider: 'anthropic',
    ttftMs: 5,
    usage: { inputTokens: 40, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

function finalTurn(text: string): WireTurnResult {
  return {
    ok: true,
    protocolUsed: 'anthropic-messages',
    stopReason: 'end_turn',
    text,
    thinking: '',
    toolCalls: [],
    resolvedModel: FRONTIER_MODEL.id,
    resolvedProvider: 'anthropic',
    ttftMs: 5,
    usage: { inputTokens: 40, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

describe('checkpoint ID run scoping and canonical ID propagation', () => {
  it('generates distinct run-scoped checkpoint IDs across sequential runs in one session without onCheckpointCreated', async () => {
    const workspace = createMemoryWorkspace({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n' });
    const sessionId = 'sess-seq-runs';

    const runSingleWrite = async (filePath: string, content: string, runId?: string) => {
      let step = 0;
      const streamed: FileCheckpointRecord[] = [];
      const streamTurn: WireStreamFn = async () => {
        step += 1;
        if (step === 1) {
          return toolTurn([makeCall(`w-${filePath}`, 'write_file', { path: filePath, content })]);
        }
        return finalTurn(`Updated ${filePath}`);
      };
      const diy = makeDiy();
      const prompt = `Update ${filePath}`;
      const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt), diy, 'pi-sovereign');
      const res = await runAdaptiveAgentLoop({
        sessionId,
        runId,
        prompt,
        model: FRONTIER_MODEL,
        diy,
        decision,
        workspace,
        streamTurn,
        onLoopEvent: (ev: AgentLoopEvent) => {
          if (ev.type === 'checkpoint_created') streamed.push(ev.checkpoint);
        },
      });
      return { res, streamed };
    };

    const run1 = await runSingleWrite('src/a.ts', 'export const a = 2;\n', 'run-alpha-1');
    const run2 = await runSingleWrite('src/b.ts', 'export const b = 2;\n', 'run-beta-2');
    const run3 = await runSingleWrite('src/a.ts', 'export const a = 3;\n');

    const id1 = run1.streamed[0]?.checkpointId;
    const id2 = run2.streamed[0]?.checkpointId;
    const id3 = run3.streamed[0]?.checkpointId;

    expect(id1).toBe(`${sessionId}-alpha1-cp-01`);
    expect(id2).toBe(`${sessionId}-nbeta2-cp-01`);
    expect(id3).toMatch(new RegExp(`^${sessionId}-r[0-9a-z]+-cp-01$`));
    expect(new Set([id1, id2, id3]).size).toBe(3);

    expect(run1.res.checkpoints?.[0]?.checkpointId).toBe(id1);
    expect(run2.res.checkpoints?.[0]?.checkpointId).toBe(id2);
    expect(run3.res.checkpoints?.[0]?.checkpointId).toBe(id3);
  });

  it('propagates store-deduplicated canonical checkpointId to checkpoint_created events for direct tools and delegate_subagent', async () => {
    const workspace = createMemoryWorkspace({ 'src/direct.ts': 'v0\n', 'src/sub.ts': 'v0\n' });
    const sessionId = 'sess-canon-01';
    const seenIds = new Set<string>();
    const persistedIds: string[] = [];

    // Pre-populate a colliding ID that both direct and subagent handlers can deduplicate against
    const onCheckpointCreated = (cp: FileCheckpointRecord) => {
      if (seenIds.has(cp.checkpointId)) {
        cp.checkpointId = `${cp.checkpointId}-dedup-${persistedIds.length + 1}`;
      }
      seenIds.add(cp.checkpointId);
      persistedIds.push(cp.checkpointId);
    };

    // Seed the exact ID the direct run will generate first
    seenIds.add(`${sessionId}-sameid-cp-01`);

    const directEvents: FileCheckpointRecord[] = [];
    let directStep = 0;
    const directDiy = makeDiy();
    const directPrompt = 'Edit src/direct.ts';
    const directRes = await runAdaptiveAgentLoop({
      sessionId,
      runId: 'sameid',
      prompt: directPrompt,
      model: FRONTIER_MODEL,
      diy: directDiy,
      decision: routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(directPrompt), directDiy, 'pi-sovereign'),
      workspace,
      onCheckpointCreated,
      onLoopEvent: (ev) => {
        if (ev.type === 'checkpoint_created') directEvents.push(ev.checkpoint);
      },
      streamTurn: async () => {
        directStep += 1;
        if (directStep === 1) {
          return toolTurn([makeCall('tc_direct', 'write_file', { path: 'src/direct.ts', content: 'v1\n' })]);
        }
        return finalTurn('Direct edit done');
      },
    });

    expect(directEvents).toHaveLength(1);
    expect(directEvents[0]?.checkpointId).toBe(`${sessionId}-sameid-cp-01-dedup-1`);
    expect(directRes.checkpoints?.[0]?.checkpointId).toBe(`${sessionId}-sameid-cp-01-dedup-1`);
    expect(persistedIds[0]).toBe(`${sessionId}-sameid-cp-01-dedup-1`);

    // Now test delegate_subagent where parent onCheckpointCreated rewrites the checkpointId
    const subEvents: FileCheckpointRecord[] = [];
    const subPersisted: string[] = [];
    let parentStep = 0;
    let childStep = 0;

    const subDiy = makeDiy();
    const subPrompt = 'Delegate editing src/sub.ts';
    const subRes = await runAdaptiveAgentLoop({
      sessionId,
      runId: 'subrun',
      prompt: subPrompt,
      model: FRONTIER_MODEL,
      diy: subDiy,
      decision: routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(subPrompt), subDiy, 'pi-sovereign'),
      workspace,
      onCheckpointCreated: (cp) => {
        cp.checkpointId = `${cp.sessionId}-canonical-sub-${subPersisted.length + 1}`;
        subPersisted.push(cp.checkpointId);
      },
      onLoopEvent: (ev) => {
        if (ev.type === 'checkpoint_created') subEvents.push(ev.checkpoint);
      },
      streamTurn: async (req) => {
        const isChild = req.messages.some((m) => m.role === 'user' && m.content === 'Edit src/sub.ts');
        if (isChild) {
          childStep += 1;
          if (childStep === 1) {
            return toolTurn([makeCall('tc_child_write', 'write_file', { path: 'src/sub.ts', content: 'v1\n' })]);
          }
          return finalTurn('Child updated src/sub.ts');
        }
        parentStep += 1;
        if (parentStep === 1) {
          return toolTurn([makeCall('tc_delegate', 'delegate_subagent', { role: 'Editor', task: 'Edit src/sub.ts', readonly: false })]);
        }
        return finalTurn('Delegation complete');
      },
    });

    expect(subPersisted).toEqual([`${sessionId}-canonical-sub-1`]);
    expect(subEvents).toHaveLength(1);
    expect(subEvents[0]?.sessionId).toBe(sessionId);
    expect(subEvents[0]?.checkpointId).toBe(`${sessionId}-canonical-sub-1`);
    expect(subRes.checkpoints).toHaveLength(1);
    expect(subRes.checkpoints?.[0]?.sessionId).toBe(sessionId);
    expect(subRes.checkpoints?.[0]?.checkpointId).toBe(`${sessionId}-canonical-sub-1`);
  });
});
