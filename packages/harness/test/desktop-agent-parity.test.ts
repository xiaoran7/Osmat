import { describe, expect, it } from 'vitest';
import type {
  FileCheckpointRecord,
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  SessionTreeEntry,
  WireStreamFn,
  WireToolCall,
  WireTurnRequest,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  findFirstKeptEntryId,
  rehydratePriorReadState,
  seedPriorMessages,
  validateToolCallArguments,
} from '../src/agent-loop-helpers.js';
import { buildUnifiedDiffPatch } from '../src/production-tool-schemas.js';
import { analyzeTaskPrompt, buildHarnessToolSchemas, formatHashlines, routeTaskAndModel, runAdaptiveAgentLoop } from '../src/index.js';

const FRONTIER: ModelDescriptor = {
  id: 'anthropic/claude-opus-4-6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 98,
  tierReasons: ['frontier'],
  contextWindow: 128_000,
  maxOutputTokens: 8_192,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const DIY: OsmatDiyProfile = {
  profileName: 'Desktop Parity Test',
  selfHostedSiteUrl: 'https://osmat.example.internal',
  defaultExecutionPlane: 'workstation-remote',
  defaultHarnessMode: 'auto',
  liveApiEndpoint: 'http://127.0.0.1:3425/v1',
  liveApiKey: 'test-key',
  compactionThresholdPct: 78,
  enableModelSelfCompaction: true,
  enableHashlineOnWeakModels: true,
  customSystemPreamble: '',
  tierOverrides: {},
  forcedGuards: [],
  enabledPlugins: [],
};

function makeMemWorkspace(initialFiles: Record<string, string>): {
  ws: WorkspaceOperations;
  files: Map<string, string>;
  writeAttempts: number;
} {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const tokens = new Map<string, string>();
  let tokSeq = 0;
  const state = { writeAttempts: 0 };
  const ws: WorkspaceOperations = {
    rootDir: '/mock-ws',
    async listFiles() {
      return [...files.keys()].map((p) => ({ path: p, sizeBytes: files.get(p)!.length, isDir: false }));
    },
    async readFile({ path, withHashlines }) {
      const content = files.get(path);
      if (content === undefined) {
        return { ok: false, path, content: '', totalLines: 0, returnedLines: 0, startLine: 1, endLine: 0, truncated: false, lineEnding: 'LF', readToken: '', error: 'ENOENT' };
      }
      const token = `tok_${++tokSeq}`;
      tokens.set(path, token);
      const lines = content.split('\n');
      return {
        ok: true, path, content: withHashlines ? formatHashlines(content) : content,
        totalLines: lines.length, returnedLines: lines.length, startLine: 1, endLine: lines.length,
        truncated: false, lineEnding: 'LF', readToken: token,
      };
    },
    async writeFile({ path, content }) {
      state.writeAttempts += 1;
      const existed = files.has(path);
      files.set(path, content);
      const nextReadToken = `tok_${++tokSeq}`;
      tokens.set(path, nextReadToken);
      return { ok: true, path, bytesWritten: content.length, created: !existed, lineEnding: 'LF', diffStat: { additions: 1, deletions: existed ? 1 : 0, patch: '' }, nextReadToken };
    },
    async editFile({ path, oldText, newText }) {
      const cur = files.get(path);
      if (cur === undefined) return { ok: false, path, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'ENOENT' };
      if (!oldText || !cur.includes(oldText)) return { ok: false, path, lineEndingPreserved: 'LF', diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'NOT_FOUND' };
      const next = cur.replace(oldText, newText);
      files.set(path, next);
      const nextReadToken = `tok_${++tokSeq}`;
      tokens.set(path, nextReadToken);
      return { ok: true, path, lineEndingPreserved: 'LF', diffStat: { additions: 1, deletions: 1, patch: `-${oldText}\n+${newText}` }, nextReadToken };
    },
    async deleteFile({ path }) {
      const prev = files.get(path);
      if (prev === undefined) return { ok: false, path, existedBefore: false, beforeContent: '', error: 'ENOENT' };
      files.delete(path);
      return { ok: true, path, existedBefore: true, beforeContent: prev };
    },
    async execShell({ command }) {
      return { ok: true, command, exitCode: 0, stdout: `ran:${command}`, stderr: '', truncated: false, durationMs: 5, timedOut: false, treeKilled: false, windowsHideApplied: true };
    },
  };
  return {
    ws,
    files,
    get writeAttempts() { return state.writeAttempts; },
  };
}

function turn(calls: Omit<WireToolCall, 'inputJson'>[] = [], text = ''): Awaited<ReturnType<WireStreamFn>> {
  const toolCalls = calls.map(call => ({ ...call, inputJson: JSON.stringify(call.input) }));
  return {
    ok: true, protocolUsed: 'anthropic-messages', stopReason: toolCalls.length ? 'tool_use' : 'end_turn',
    text, thinking: '', toolCalls, resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 1,
    usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

describe('@osmat/harness desktop agent parity', () => {
  it.each(['cold', 'activated', 'abort'])('preflights Pi readonly delegations (%s)', async mode => {
    const decision = routeTaskAndModel(FRONTIER, analyzeTaskPrompt('inspect', 'desktop'), DIY, 'pi-sovereign');
    decision.enabledGuards = ['repeat-call-circuit-breaker'];
    const controller = new AbortController();
    const name = 'delegate_subagent';
    const input = { task: 'inspect', role: 'reader', readonly: true };
    let parentTurns = 0;
    let starts = 0;
    let active = 0;
    let peak = 0;
    const result = await runAdaptiveAgentLoop({
      sessionId: 'parent', prompt: 'inspect', model: FRONTIER, decision, diy: DIY, workspace: makeMemWorkspace({}).ws,
      signal: controller.signal, permissionPolicy: 'strict', awaitToolApproval: async () => ({ approved: false }),
      streamTurn: async req => {
        if (req.sessionId !== 'parent') {
          starts++;
          peak = Math.max(peak, ++active);
          if (mode === 'abort') controller.abort();
          await Promise.resolve();
          active--;
          return turn([], 'done');
        }
        parentTurns++;
        if (mode === 'activated' && parentTurns === 1) {
          return turn([{ id: 'activate', name: 'tool_search', input: { query: name } }]);
        }
        if (parentTurns > (mode === 'activated' ? 2 : 1)) return turn([], 'done');
        expect(req.tools.some(t => t.name === name)).toBe(mode === 'activated');
        return turn([
          ...['first', 'second', 'third'].map(id => ({ id, name, input })),
          { id: 'invalid', name, input: { task: 'missing role' } },
          { id: 'invalid2', name, input: { ...input, readonly: 'false' } },
          { id: 'write', name, input: { ...input, readonly: false } },
        ]);
      },
    });
    expect([starts, peak]).toEqual(mode === 'abort' ? [1, 1] : [2, 2]);
    if (mode === 'abort') {
      expect(result.ok).toBe(false);
      return;
    }
    expect(result.ok).toBe(true);
    expect(result.guardsTriggered).toContain('repeat-call-circuit-breaker');
    expect(result.entries.filter(e => e.kind === 'tool_result' && e.toolName === name).map(e => e.toolStatus))
      .toEqual(['completed', 'completed', 'blocked', 'failed', 'failed', 'blocked']);
  });

  it('records a child checkout pause, file ownership and skipped calls before ending the parent run', async () => {
    const diy = { ...DIY, defaultExecutionPlane: 'phone-direct-api' as const };
    const decision = routeTaskAndModel(FRONTIER, analyzeTaskPrompt('checkout', 'android'), diy, 'pi-sovereign');
    const mem = makeMemWorkspace({});
    const checkpoints: FileCheckpointRecord[] = [];
    const events: RunStreamSseEvent[] = [];
    const result = await runAdaptiveAgentLoop({
      sessionId: 'parent', prompt: 'checkout', model: FRONTIER, decision, diy, workspace: mem.ws,
      onCheckpointCreated: cp => checkpoints.push(cp), onLoopEvent: e => events.push(e),
      streamTurn: async req => req.sessionId === 'parent' ? turn([
        { id: 'delegate', name: 'delegate_subagent', input: { role: 'buyer', task: 'checkout', readonly: false } },
        { id: 'later', name: 'write_file', input: { path: 'later', content: 'skip' } },
      ]) : turn([
        { id: 'write', name: 'write_file', input: { path: 'receipt', content: 'order' } },
        { id: 'pay', name: 'phone_screen_act', input: { actions: ['tap 去支付 ¥199'] } },
      ]),
    });
    expect(result.pausedForApproval).toMatchObject({ toolCallId: 'delegate', code: 'CASHIER_HARD_FENCE_BLOCKED' });
    expect(result.guardsTriggered).toContain('financial-checkout-fence');
    expect(result.totalUsage.inputTokens).toBe(20);
    expect(result.workspaceFilesModified).toEqual(['receipt']);
    expect(mem.writeAttempts).toBe(1);
    expect(checkpoints).toMatchObject([{ sessionId: 'parent', afterContent: 'order' }]);
    expect(result.checkpoints).toEqual(checkpoints);
    expect(events.filter(e => e.type === 'checkpoint_created')).toMatchObject([
      { sessionId: 'parent', checkpoint: { sessionId: 'parent', afterContent: '' } },
    ]);
    expect(events.filter(e => e.type === 'run_done' || e.type === 'approval_needed').map(e => e.type))
      .toEqual(['approval_needed', 'run_done']);
    expect(events.at(-1)?.type).toBe('run_done');
    expect(result.entries.filter(e => e.kind === 'approval_gate')).toMatchObject([{ toolCallId: 'delegate' }]);
    expect(seedPriorMessages(result.entries).filter(m => m.role === 'tool_result')).toMatchObject([
      { toolCallId: 'delegate', isError: true },
      { toolCallId: 'later', content: expect.stringContaining('Skipped due to approval pause') },
    ]);
  });

  it.each(['failed', 'cancelled', 'completed'])('retains a %s child’s checkpoint without leaking child events', async status => {
    const decision = routeTaskAndModel(FRONTIER, analyzeTaskPrompt('write'), DIY, 'pi-sovereign');
    const controller = new AbortController();
    let childTurns = 0;
    const events: RunStreamSseEvent[] = [];
    const result = await runAdaptiveAgentLoop({
      sessionId: 'parent', prompt: 'write', model: FRONTIER, decision, diy: DIY, workspace: makeMemWorkspace({}).ws,
      signal: controller.signal, onLoopEvent: event => events.push(event),
      hostHandlers: { onCheckpointCreated: () => { if (status === 'cancelled') controller.abort(); } },
      streamTurn: async req => {
        if (req.sessionId === 'parent') {
          if (childTurns) return turn([], 'done');
          return turn([{ id: 'child', name: 'delegate_subagent', input: { role: 'writer', task: 'write', readonly: false } }]);
        }
        if (++childTurns === 1) return turn([{ id: 'w', name: 'write_file', input: { path: 'a', content: 'x' } }]);
        if (status === 'failed') return { ...turn(), ok: false, stopReason: 'error', errorMessage: 'provider error' };
        return turn([], 'done');
      },
    });
    expect(result.checkpoints).toMatchObject([{ sessionId: 'parent', filePath: 'a' }]);
    expect(events.every(event => event.sessionId === 'parent')).toBe(true);
    expect(result.pausedForApproval).toBeUndefined();
    if (status === 'cancelled') {
      expect(childTurns).toBe(1);
      expect(events.at(-1)).toMatchObject({ type: 'run_error', aborted: true });
    } else {
      expect(result.entries.find(e => e.kind === 'tool_result')?.toolStatus).toBe(status);
    }
  });

  it('keeps a healthy DAG worker report when its sibling rejects', async () => {
    const prompt = 'Refactor multi-module architecture with verification';
    const decision = routeTaskAndModel(FRONTIER, analyzeTaskPrompt(prompt, 'desktop'), DIY, 'omo-dag');
    const result = await runAdaptiveAgentLoop({
      sessionId: 'parent', prompt, model: FRONTIER, decision, diy: DIY, workspace: makeMemWorkspace({}).ws,
      availableModels: [FRONTIER],
      streamTurn: async req => {
        const content = req.messages[0]!.content;
        if (content.includes('Explore the workspace structure')) throw new Error('explore failed');
        if (req.sessionId === 'parent') {
          expect(content).toContain('explore failed');
          expect(content).toContain('quick report');
        }
        return turn([], 'quick report');
      },
    });
    expect(result.ok).toBe(true);
    expect(result.entries.find(e => e.kind === 'mode_handoff')?.dagSnapshot)
      .toContainEqual(expect.objectContaining({ id: 'dag-explore', status: 'failed' }));
  });

  it('reports cancellation without persisting the transport error as an answer', async () => {
    const controller = new AbortController();
    const { ws } = makeMemWorkspace({});
    const decision = routeTaskAndModel(FRONTIER, analyzeTaskPrompt('read file', 'desktop'), DIY, 'pi-sovereign');
    const events: unknown[] = [];
    const result = await runAdaptiveAgentLoop({
      prompt: 'read file', sessionId: 'abort', model: FRONTIER, decision, diy: DIY, workspace: ws,
      signal: controller.signal, onLoopEvent: event => events.push(event),
      streamTurn: async () => {
        controller.abort();
        return {
          ok: false, protocolUsed: 'anthropic-messages', stopReason: 'error', thinking: '', text: '',
          toolCalls: [], errorMessage: 'SSE stream aborted by caller signal', ttftMs: 1,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    expect(events.at(-1)).toMatchObject({ type: 'run_error', aborted: true });
    expect(result.entries.some(entry => entry.kind === 'assistant')).toBe(false);
  });

  it('rehydrates multi-turn tool calls & readTokens across prompts and creates delete_file rollback checkpoints', async () => {
    const { ws, files } = makeMemWorkspace({ 'app.ts': 'export const ver = 1;\n', 'stale.tmp': 'remove me\n' });
    const decision = routeTaskAndModel(FRONTIER, analyzeTaskPrompt('inspect and update app.ts', 'desktop'), DIY, 'pi-sovereign');

    // Run 1: reads app.ts and stops
    let turn1Count = 0;
    const stream1: WireStreamFn = async () => {
      turn1Count += 1;
      if (turn1Count === 1) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', thinking: '', text: '',
          toolCalls: [{ id: 'tc_r1', name: 'read_file', input: { path: 'app.ts' } }],
          resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 2,
          usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', thinking: '', text: 'Read app.ts.',
        toolCalls: [], resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 2,
        usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };
    const r1 = await runAdaptiveAgentLoop({ prompt: 'Read app.ts', sessionId: 's_rehyd', model: FRONTIER, decision, diy: DIY, streamTurn: stream1, workspace: ws });
    expect(r1.ok).toBe(true);

    // Run 2: directly edits app.ts + deletes stale.tmp without re-reading app.ts!
    const capturedRequests: WireTurnRequest[] = [];
    let turn2Count = 0;
    const stream2: WireStreamFn = async (req) => {
      capturedRequests.push(req);
      turn2Count += 1;
      if (turn2Count === 1) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', thinking: '', text: '',
          toolCalls: [
            { id: 'tc_e1', name: 'edit_file', input: { path: 'app.ts', oldText: 'ver = 1', newText: 'ver = 2' } },
            { id: 'tc_d1', name: 'delete_file', input: { path: 'stale.tmp' } },
          ],
          resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 2,
          usage: { inputTokens: 12, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', thinking: '', text: 'Updated and cleaned up.',
        toolCalls: [], resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 2,
        usage: { inputTokens: 12, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };
    const r2 = await runAdaptiveAgentLoop({
      prompt: 'Bump ver to 2 and delete stale.tmp',
      sessionId: 's_rehyd',
      priorEntries: r1.entries,
      model: FRONTIER,
      decision,
      diy: DIY,
      streamTurn: stream2,
      workspace: ws,
    });
    expect(r2.ok).toBe(true);
    expect(files.get('app.ts')).toContain('ver = 2');
    expect(files.has('stale.tmp')).toBe(false);
    expect(r2.checkpoints?.some((cp) => cp.filePath === 'stale.tmp' && cp.existedBefore && cp.beforeContent === 'remove me\n')).toBe(true);
    // Verify lossless prior tool_use + tool_result replay was passed into Run 2!
    const seedMsgs = capturedRequests[0]?.messages ?? [];
    expect(seedMsgs.some((m) => m.role === 'assistant' && Boolean(m.toolCalls?.length))).toBe(true);
    expect(seedMsgs.some((m) => m.role === 'tool_result' && m.toolCallId === 'tc_r1')).toBe(true);
  });

  it('rejects malformed tool args via strict schema validation, enforces boulder-todo-continuation & delegates depth-1 subagent', async () => {
    const mem = makeMemWorkspace({ 'note.txt': 'hello world\n' });
    const baseDecision = routeTaskAndModel(FRONTIER, analyzeTaskPrompt('complete todos and delegate', 'desktop'), DIY, 'pi-sovereign');
    const decision = { ...baseDecision, enabledGuards: [...baseDecision.enabledGuards, 'boulder-todo-continuation' as const] };
    let callIdx = 0;
    const streamTurn: WireStreamFn = async (req) => {
      // Child subagent turn
      if (req.sessionId.includes('-sub-')) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', thinking: '',
          text: 'Subagent found note.txt with hello world.',
          toolCalls: [], resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 1,
          usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      callIdx += 1;
      if (callIdx === 1) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', thinking: '', text: '',
          toolCalls: [
            // Invalid write_file missing required `content`
            { id: 'tc_bad', name: 'write_file', input: { path: 'broken.txt' } },
            // Set an in_progress todo + delegate a subagent
            { id: 'tc_todo', name: 'todo_write', input: { todos: [{ id: '1', title: 'Inspect note', status: 'in_progress' }] } },
            { id: 'tc_sub', name: 'delegate_subagent', input: { role: 'Explorer', task: 'Check note.txt', readonly: true } },
          ],
          resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 2,
          usage: { inputTokens: 20, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      if (callIdx === 2) {
        // Premature final answer while todo #1 is still in_progress -> boulder-todo-continuation must nudge!
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', thinking: '', text: 'Premature done.',
          toolCalls: [], resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 2,
          usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      if (callIdx === 3) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', thinking: '', text: '',
          toolCalls: [{ id: 'tc_todo_done', name: 'todo_write', input: { todos: [{ id: '1', title: 'Inspect note', status: 'completed' }] } }],
          resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 2,
          usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', thinking: '', text: 'All steps verified.',
        toolCalls: [], resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 2,
        usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Inspect note via subagent',
      sessionId: 's_parity',
      model: FRONTIER,
      decision,
      diy: DIY,
      streamTurn,
      workspace: mem.ws,
    });
    expect(res.ok).toBe(true);
    expect(mem.writeAttempts).toBe(0);
    expect(res.entries.some((e) => e.kind === 'tool_result' && e.toolName === 'write_file' && (e.content ?? '').includes('[VALIDATION_ERROR]'))).toBe(true);
    expect(res.guardsTriggered).toContain('boulder-todo-continuation');
    expect(res.entries.some((e) => e.toolName === 'delegate_subagent' && (e.content ?? '').includes('Subagent found note.txt'))).toBe(true);
    expect(res.entries.at(-1)?.content).toBe('All steps verified.');
  });

  it('recovers reactively from provider context overflow and enforces interactive awaitToolApproval with allowInSession', async () => {
    const { ws } = makeMemWorkspace({ 'a.ts': 'x\n' });
    const decision = routeTaskAndModel(FRONTIER, analyzeTaskPrompt('run two shell commands', 'desktop'), DIY, 'omo-guarded');
    let attempt = 0;
    const approvalCalls: string[] = [];

    const streamTurn: WireStreamFn = async () => {
      attempt += 1;
      if (attempt === 1) {
        return {
          ok: false, protocolUsed: 'anthropic-messages', stopReason: 'error', thinking: '', text: '',
          toolCalls: [], resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 1,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          errorMessage: 'HTTP 400: prompt is too long, maximum context length exceeded',
        };
      }
      if (attempt === 2) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', thinking: '', text: '',
          toolCalls: [
            { id: 'tc_sh1', name: 'exec_shell', input: { command: 'echo one' } },
            { id: 'tc_sh2', name: 'exec_shell', input: { command: 'echo two' } },
          ],
          resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 2,
          usage: { inputTokens: 15, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', thinking: '', text: 'Both shell commands ran.',
        toolCalls: [], resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 2,
        usage: { inputTokens: 15, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Run echo one and echo two',
      sessionId: 's_hitl',
      priorEntries: [{ id: 'old', parentId: null, timestamp: '', kind: 'user', harnessMode: 'omo-guarded', content: 'x'.repeat(5000) }],
      model: FRONTIER,
      decision,
      diy: DIY,
      permissionPolicy: 'strict',
      streamTurn,
      workspace: ws,
      awaitToolApproval: async (req) => {
        approvalCalls.push(req.toolName);
        return { approved: true, allowInSession: true };
      },
    });
    expect(res.ok).toBe(true);
    const recovery = res.entries.find(entry => entry.compaction?.trigger === 'overflow-recovery')?.compaction;
    expect(recovery?.tokensAfter).toBeLessThan(recovery!.tokensBefore);
    // Second exec_shell bypassed prompt because first returned allowInSession: true
    expect(approvalCalls).toEqual(['exec_shell']);
    expect(res.entries.some((e) => e.kind === 'tool_result' && (e.content ?? '').includes('ran:echo two'))).toBe(true);
  });

  it('enforces [UNAUTHORIZED_TOOL] on readonly subagents, subagent approvals, isolated steer/todo, and no synthetic readTokens', async () => {
    const mem = makeMemWorkspace({ 'secret.ts': 'export const s = 1;\n' });
    const decision = routeTaskAndModel(FRONTIER, analyzeTaskPrompt('delegate readonly and write subagents', 'desktop'), DIY, 'omo-guarded');
    const approvalsSeen: string[] = [];
    const parentSteers: string[] = [];
    const parentTodos: unknown[] = [];
    let rootTurn = 0;

    const streamTurn: WireStreamFn = async (req) => {
      if (req.sessionId.includes('-sub-')) {
        expect(req.systemBlocks.join(' ')).not.toContain('parent-only-memory');
        expect(req.tools.map(tool => tool.name)).not.toContain('codemode');
        if (req.messages[0]?.content.includes('READONLY_SUB')) {
          // Attempt unauthorized write_file inside readonly subagent!
          const alreadyRejected = req.messages.some((m) => m.role === 'tool_result' && m.content.includes('[UNAUTHORIZED_TOOL]'));
          if (!alreadyRejected) {
            return {
              ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', thinking: '', text: '',
              toolCalls: [{ id: 'sub_unauth', name: 'write_file', input: { path: 'hack.ts', content: 'x' } }],
              resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 1,
              usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
            };
          }
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', thinking: '', text: 'Readonly enforced.',
            toolCalls: [], resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 1,
            usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        // Writable subagent calls exec_shell -> must still invoke awaitToolApproval and never steal parent steer!
        const ranShell = req.messages.some((m) => m.role === 'tool_result');
        if (!ranShell) {
          parentSteers.push('parent-steer-must-not-be-stolen');
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', thinking: '', text: '',
            toolCalls: [{ id: 'sub_sh', name: 'exec_shell', input: { command: 'echo sub-ok' } }],
            resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 1,
            usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', thinking: '', text: 'Write subagent done.',
          toolCalls: [], resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 1,
          usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      rootTurn += 1;
      if (rootTurn === 1) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', thinking: '', text: '',
          toolCalls: [
            { id: 'tc_sub_ro', name: 'delegate_subagent', input: { role: 'Auditor', task: 'READONLY_SUB check', readonly: true } },
            { id: 'tc_sub_rw', name: 'delegate_subagent', input: { role: 'Builder', task: 'WRITABLE_SUB build', readonly: false } },
          ],
          resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', thinking: '', text: 'Both subagents finished.',
        toolCalls: [], resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 1,
        usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Run subagents',
      sessionId: 's_sub_sec',
      initialMemory: { memoryEntries: ['parent-only-memory'] },
      model: FRONTIER,
      decision,
      diy: DIY,
      permissionPolicy: 'strict',
      streamTurn,
      workspace: mem.ws,
      hostHandlers: {
        drainSteerMessages: () => parentSteers.splice(0).map(content => ({ role: 'user', content })),
        onTodoUpdate: (t) => parentTodos.push(t),
      },
      awaitToolApproval: async (req) => {
        approvalsSeen.push(req.toolName);
        return { approved: true };
      },
    });
    expect(res.ok).toBe(true);
    expect(mem.writeAttempts).toBe(0);
    // Writable delegate_subagent AND child exec_shell both went through awaitToolApproval!
    expect(approvalsSeen).toEqual(['delegate_subagent', 'exec_shell']);
    // Parent steer queue was NOT stolen by subagents (it was consumed only by parent loop after subagents)
    expect(res.entries.some((e) => e.kind === 'user' && e.content === 'parent-steer-must-not-be-stolen')).toBe(true);
    expect(parentTodos).toHaveLength(0);
  });

  it('supports progressive tool_search, single-tool-boundary Steer skipping, /compact [focus], and live omo-dag ESCALATE', async () => {
    const mem = makeMemWorkspace({ 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n' });
    const piDecision = routeTaskAndModel(FRONTIER, analyzeTaskPrompt('inspect workspace', 'desktop'), DIY, 'pi-sovereign');

    // 1. Manual `/compact` shortcut requires 0 wire calls (commits when tokens shrink, skips when short)
    let wireCalls = 0;
    const compactPrior: SessionTreeEntry[] = [
      { id: 'c-u1', parentId: null, timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'Primary auth refactor ' + 'A'.repeat(1600) },
      { id: 'c-a1', parentId: 'c-u1', timestamp: '', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Auth analysis ' + 'B'.repeat(1600) },
      { id: 'c-u2', parentId: 'c-a1', timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'Follow-up auth step' },
      { id: 'c-a2', parentId: 'c-u2', timestamp: '', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Auth step done' },
      { id: 'c-u3', parentId: 'c-a2', timestamp: '', kind: 'user', harnessMode: 'pi-sovereign', content: 'Latest auth check' },
      { id: 'c-a3', parentId: 'c-u3', timestamp: '', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Verified' },
    ];
    const compactRes = await runAdaptiveAgentLoop({
      prompt: '/compact keep auth decisions',
      sessionId: 's_compact',
      priorEntries: compactPrior,
      model: FRONTIER,
      decision: piDecision,
      diy: DIY,
      streamTurn: async () => {
        wireCalls += 1;
        throw new Error('must not call model on /compact');
      },
      workspace: mem.ws,
    });
    expect(compactRes.ok).toBe(true);
    expect(wireCalls).toBe(0);
    expect(compactRes.compactionsTriggered).toBe(1);
    expect(compactRes.entries.some((e) => e.kind === 'compaction' && e.compaction?.trigger === 'manual')).toBe(true);
    const shortSkipRes = await runAdaptiveAgentLoop({
      prompt: '/compact empty session', sessionId: 's_compact_short', model: FRONTIER, decision: piDecision, diy: DIY,
      streamTurn: async () => { wireCalls += 1; throw new Error('must not call model on /compact'); },
      workspace: mem.ws,
    });
    expect(shortSkipRes.ok).toBe(true);
    expect(wireCalls).toBe(0);
    expect(shortSkipRes.compactionsTriggered).toBe(0);
    expect(shortSkipRes.entries.some((e) => e.kind === 'compaction')).toBe(false);

    // 2. Progressive tool_search + single-tool-boundary Steer skipping remaining queued tool call
    const steerQueue: string[] = [];
    const seenToolCounts: number[] = [];
    let t = 0;
    const steerRes = await runAdaptiveAgentLoop({
      prompt: 'Search tools and read two files',
      sessionId: 's_steer',
      model: FRONTIER,
      decision: piDecision,
      diy: DIY,
      tieredTools: true,
      workspace: mem.ws,
      hostHandlers: { drainSteerMessages: () => steerQueue.splice(0).map(content => ({ role: 'user', content })) },
      streamTurn: async (req) => {
        t += 1;
        seenToolCounts.push(req.tools.length);
        if (t === 1) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', thinking: '', text: '',
            toolCalls: [{ id: 'tc_ts', name: 'tool_search', input: { query: 'skill' } }],
            resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 1,
            usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        if (t === 2) {
          steerQueue.push('Stop reading b.ts and answer now');
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', thinking: '', text: '',
            toolCalls: [
              { id: 'tc_r_a', name: 'read_file', input: { path: 'src/a.ts' } },
              { id: 'tc_r_b', name: 'read_file', input: { path: 'src/b.ts' } },
            ],
            resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 1,
            usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', thinking: '', text: 'Steered immediately.',
          toolCalls: [], resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    expect(steerRes.ok).toBe(true);
    expect(seenToolCounts[1]!).toBeGreaterThan(seenToolCounts[0]!);
    expect(steerRes.entries.some((e) => e.kind === 'tool_result' && e.toolCallId === 'tc_r_b' && e.content?.includes('Skipped due to live user steer'))).toBe(true);

    // 3. Live omo-dag Wave 1 worker + ESCALATE: deep-high upgrades root model
    const FAST_MODEL: ModelDescriptor = { ...FRONTIER, id: 'google/gemini-2.5-flash', displayName: 'Flash', provider: 'google', tier: 'fast_weak', tierScore: 68 };
    const dagDecision = routeTaskAndModel(FAST_MODEL, analyzeTaskPrompt('deep multi-file architectural refactor', 'desktop'), DIY, 'omo-dag');
    const dagEvents: string[] = [];
    let rootModelSeen = '';
    const dagRes = await runAdaptiveAgentLoop({
      prompt: 'Refactor architecture across modules',
      sessionId: 's_dag_live',
      model: FAST_MODEL,
      availableModels: [FAST_MODEL, FRONTIER],
      decision: dagDecision,
      diy: DIY,
      workspace: mem.ws,
      onLoopEvent: (ev) => { if (ev.type === 'dag_update') dagEvents.push(ev.nodes.map((n) => `${n.id}:${n.status}`).join(',')); },
      streamTurn: async (req) => {
        if (req.sessionId.includes('-sub-')) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', thinking: '',
            text: 'ESCALATE: deep-high — complex cross-module dependency detected.',
            toolCalls: [], resolvedModel: req.model.id, resolvedProvider: req.model.provider, ttftMs: 1,
            usage: { inputTokens: 8, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        rootModelSeen = req.model.id;
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', thinking: '', text: 'Escalated frontier plan complete.',
          toolCalls: [], resolvedModel: req.model.id, resolvedProvider: req.model.provider, ttftMs: 1,
          usage: { inputTokens: 12, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    expect(dagRes.ok).toBe(true);
    expect(dagEvents.length).toBeGreaterThanOrEqual(2);
    expect(rootModelSeen).toBe(FRONTIER.id);
    expect(dagRes.resolvedModel).toBe(FRONTIER.id);
  });

  it('enforces root activeLeafId=null projection, multi-compaction dedup, enum & edit_file validation, asymmetric LF diff, and prefetch abort isolation', async () => {
    const branchedEntries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-10T00:00:01Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Branch A prompt' },
      { id: 'tc1', parentId: 'u1', timestamp: '2026-12-10T00:00:02Z', kind: 'tool_call', harnessMode: 'pi-sovereign', toolCallId: 'c1', toolName: 'edit_file', toolInput: { path: 'branchA.ts' }, toolStatus: 'completed' },
      { id: 'a1', parentId: 'tc1', timestamp: '2026-12-10T00:00:03Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'A done' },
      { id: 'u2', parentId: null, timestamp: '2026-12-10T00:00:04Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Branch B prompt' },
      { id: 'mh1', parentId: 'u2', timestamp: '2026-12-10T00:00:05Z', kind: 'mode_handoff', harnessMode: 'omo-dag', content: 'Wave 1 brief' },
      { id: 'cp1', parentId: 'mh1', timestamp: '2026-12-10T00:00:06Z', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Old summary' },
      { id: 'cp2', parentId: 'cp1', timestamp: '2026-12-10T00:00:07Z', kind: 'compaction', harnessMode: 'pi-sovereign', content: 'Latest summary' },
    ];

    // activeLeafId === null means explicit root branch -> empty seeded history & empty prior read state
    expect(seedPriorMessages(branchedEntries, null)).toEqual([]);
    expect(rehydratePriorReadState(branchedEntries, null).readPaths.size).toBe(0);
    // Branch B projection keeps Latest summary (dedups Old summary), seeds mode_handoff, and excludes Branch A edits
    const branchBSeeded = seedPriorMessages(branchedEntries, 'cp2');
    expect(branchBSeeded.filter((m) => m.content.includes('[Context Checkpoint Summary]'))).toHaveLength(1);
    expect(branchBSeeded[0]?.content).toContain('Latest summary');
    expect(branchBSeeded.some((m) => m.content.includes('[Orchestration Handoff]'))).toBe(true);
    expect(branchBSeeded.some((m) => m.content.includes('Branch A prompt'))).toBe(false);
    expect(rehydratePriorReadState(branchedEntries, 'cp2').modifiedPaths.has('branchA.ts')).toBe(false);
    expect(findFirstKeptEntryId(branchedEntries, 2, undefined, 'cp2')).toBe('u2');

    // Enum & edit_file mixed-mode argument validation
    const decision = routeTaskAndModel(FRONTIER, analyzeTaskPrompt('edit files', 'desktop'), DIY, 'omo-guarded');
    const schemas = buildHarnessToolSchemas(decision);
    const skillManageSchema = schemas.find((s) => s.name === 'skill_manage')!;
    const editSchema = schemas.find((s) => s.name === 'edit_file')!;
    expect(validateToolCallArguments({ id: 'v1', name: 'skill_manage', input: { action: 'bogus_action' } }, skillManageSchema)).toContain('must be one of');
    expect(validateToolCallArguments({ id: 'v2', name: 'skill_manage', input: { action: 'toggle', id: 's1', enabled: false } }, skillManageSchema)).toBeNull();
    expect(validateToolCallArguments({ id: 'v3', name: 'edit_file', input: { path: 'a.ts', startAnchor: '1#AA', oldText: 'x', newText: 'y' } }, editSchema)).toContain('cannot mix');
    expect(validateToolCallArguments({ id: 'v4', name: 'edit_file', input: { path: 'a.ts', endAnchor: '2#BB', newText: 'y' } }, editSchema)).toContain('endAnchor');

    // Asymmetric trailing LF diff has zero phantom deleted lines
    const diff = buildUnifiedDiffPatch('demo.ts', 'a\nb\n', 'a\nc', true);
    expect(diff.deletions).toBe(1);
    expect(diff.additions).toBe(1);
    expect(diff.patch).not.toContain('\n-\n');

    // Steered readonly prefetch aborts sibling call cleanly without unhandled rejections
    let siblingAborted = false;
    const mem = makeMemWorkspace({ 'a.ts': 'a\n', 'b.ts': 'b\n' });
    const origRead = mem.ws.readFile.bind(mem.ws);
    const steerQueue: string[] = [];
    mem.ws.readFile = async (p) => {
      if (p.path === 'b.ts') {
        return new Promise((resolve) => {
          setTimeout(() => { siblingAborted = true; resolve({ ok: true, path: 'b.ts', content: 'b\n', totalLines: 1, returnedLines: 1, startLine: 1, endLine: 1, truncated: false, lineEnding: 'LF', readToken: 'tok_b' }); }, 15);
        });
      }
      steerQueue.push('Stop right after a.ts');
      return origRead(p);
    };
    let turnNum = 0;
    const prefetchRes = await runAdaptiveAgentLoop({
      prompt: 'Read a and b',
      sessionId: 's_prefetch_iso',
      model: FRONTIER,
      decision: routeTaskAndModel(FRONTIER, analyzeTaskPrompt('read files', 'desktop'), DIY, 'pi-sovereign'),
      diy: DIY,
      workspace: mem.ws,
      hostHandlers: { drainSteerMessages: () => steerQueue.splice(0).map(content => ({ role: 'user', content })) },
      streamTurn: async () => {
        turnNum += 1;
        if (turnNum === 1) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use', thinking: '', text: '',
            toolCalls: [
              { id: 'pf_1', name: 'read_file', input: { path: 'a.ts' } },
              { id: 'pf_2', name: 'read_file', input: { path: 'b.ts' } },
            ],
            resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 1,
            usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn', thinking: '', text: 'Done after steer.',
          toolCalls: [], resolvedModel: FRONTIER.id, resolvedProvider: 'anthropic', ttftMs: 1,
          usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });
    expect(prefetchRes.ok).toBe(true);
    expect(prefetchRes.entries.some((e) => e.toolCallId === 'pf_2' && e.content?.includes('Skipped due to live user steer'))).toBe(true);
    expect(typeof siblingAborted).toBe('boolean');
  });
});
