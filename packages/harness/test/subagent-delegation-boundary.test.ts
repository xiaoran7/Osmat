import { describe, expect, it } from 'vitest';
import type {
  FileCheckpointRecord,
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  SessionTreeEntry,
  TodoChecklistItem,
  WireStreamFn,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  executeLiveOmoDagPrelude,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

/**
 * Unit tests for subagent delegation boundary propagation:
 * - Child `pausedForApproval` (e.g. CASHIER_HARD_FENCE_BLOCKED) halts parent loop
 * - Child `FileCheckpointRecord` normalization across result, host handler, and selective SSE bridge
 * - Wave 1 OMO DAG worker rejection isolation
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
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const FAST_MODEL: ModelDescriptor = {
  ...FRONTIER_MODEL,
  id: 'google/gemini-2.5-flash',
  displayName: 'Gemini 2.5 Flash',
  provider: 'google',
  tier: 'fast_weak',
  tierScore: 68,
};

const DIY: OsmatDiyProfile = {
  profileName: 'Delegation Boundary Test',
  selfHostedSiteUrl: 'https://osmat.example.internal',
  defaultExecutionPlane: 'phone-direct-api',
  defaultHarnessMode: 'auto',
  liveApiEndpoint: 'http://127.0.0.1:3425/v1',
  liveApiKey: 'test-key',
  compactionThresholdPct: 78,
  enableModelSelfCompaction: true,
  enableHashlineOnWeakModels: false,
  customSystemPreamble: '',
  tierOverrides: {},
  forcedGuards: [],
  enabledPlugins: [],
};

function makeMemWorkspace(seed: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(seed));
  let tokSeq = 0;
  const workspace: WorkspaceOperations = {
    rootDir: '/mock-workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, content]) => ({
        path,
        sizeBytes: content.length,
        updatedAt: '2026-12-21T00:00:00.000Z',
        lineCount: content.split('\n').length,
      }));
    },
    async readFile({ path }) {
      const content = files.get(path);
      if (content === undefined) {
        return {
          ok: false, path, content: '', totalLines: 0, returnedLines: 0,
          startLine: 1, endLine: 0, truncated: false, lineEnding: 'LF', readToken: '',
          error: `ENOENT: "${path}"`,
        };
      }
      tokSeq += 1;
      const lines = content.split('\n');
      return {
        ok: true, path, content, totalLines: lines.length, returnedLines: lines.length,
        startLine: 1, endLine: lines.length, truncated: false, lineEnding: 'LF',
        readToken: `rtok-${tokSeq}`,
      };
    },
    async writeFile({ path, content }) {
      const existed = files.has(path);
      files.set(path, content);
      tokSeq += 1;
      const additions = content.split('\n').length;
      return {
        ok: true, path, bytesWritten: content.length, created: !existed, lineEnding: 'LF',
        diffStat: { additions, deletions: 0, patch: `@@ +1,${additions} @@` },
        nextReadToken: `rtok-${tokSeq}`,
      };
    },
    async editFile({ path, oldText, newText }) {
      const current = files.get(path);
      if (current === undefined || !oldText || !current.includes(oldText)) {
        return {
          ok: false, path, lineEndingPreserved: 'LF',
          diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'edit failed',
        };
      }
      files.set(path, current.replace(oldText, newText ?? ''));
      tokSeq += 1;
      return {
        ok: true, path, lineEndingPreserved: 'LF',
        diffStat: { additions: 1, deletions: 1, patch: '@@ -1 +1 @@' },
        nextReadToken: `rtok-${tokSeq}`,
      };
    },
    async execShell({ command }) {
      return {
        ok: true, command, exitCode: 0, stdout: 'ok', stderr: '',
        truncated: false, durationMs: 5, timedOut: false, treeKilled: false, windowsHideApplied: true,
      };
    },
  };
  return { workspace, files };
}

describe('@osmat/harness — delegation boundary approvals, checkpoints, and DAG isolation', () => {
  it('propagates child CASHIER_HARD_FENCE_BLOCKED pause and normalized checkpoints in CheckoutWorker scenario', async () => {
    const { workspace, files } = makeMemWorkspace();
    const parentSessionId = 'sess-checkout-parent';
    const decision = routeTaskAndModel(
      FRONTIER_MODEL,
      analyzeTaskPrompt('Write receipt and complete phone checkout', 'android'),
      DIY,
      'pi-sovereign',
    );

    const loopEvents: RunStreamSseEvent[] = [];
    const persistedCheckpoints: FileCheckpointRecord[] = [];
    const parentSteers = ['keep-this-steer-for-parent'];
    const parentTodos: TodoChecklistItem[][] = [];

    let parentTurn = 0;
    let childTurn = 0;
    const streamTurn: WireStreamFn = async (req) => {
      if (req.sessionId.includes('-sub-')) {
        childTurn += 1;
        req.onEvent?.({ type: 'text_delta', delta: `child-noisy-delta-${childTurn}` });
        if (childTurn === 1) {
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use',
            thinking: 'Child writing receipt then tapping checkout.',
            text: '',
            toolCalls: [
              {
                id: 'child_write_1',
                name: 'write_file',
                input: { path: 'src/receipt.txt', content: 'order=9001\ntotal=49.00\n' },
                inputJson: JSON.stringify({ path: 'src/receipt.txt', content: 'order=9001\ntotal=49.00\n' }),
              },
              {
                id: 'child_act_1',
                name: 'phone_screen_act',
                input: { actions: ['tap #checkout-pay'] },
                inputJson: JSON.stringify({ actions: ['tap #checkout-pay'] }),
              },
            ],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: 'anthropic', ttftMs: 5,
            usage: { inputTokens: 20, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        throw new Error('Child loop must pause immediately on CASHIER_HARD_FENCE_BLOCKED');
      }

      parentTurn += 1;
      if (parentTurn === 1) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use',
          thinking: '', text: '',
          toolCalls: [
            {
              id: 'tc_checkout',
              name: 'delegate_subagent',
              input: { role: 'CheckoutWorker', task: 'Write src/receipt.txt and complete payment', readonly: false },
              inputJson: JSON.stringify({ role: 'CheckoutWorker', task: 'Write src/receipt.txt and complete payment', readonly: false }),
            },
          ],
          resolvedModel: FRONTIER_MODEL.id, resolvedProvider: 'anthropic', ttftMs: 5,
          usage: { inputTokens: 30, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      throw new Error('Parent loop must not continue to turn 2 after child approval pause');
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Delegate checkout flow to CheckoutWorker',
      sessionId: parentSessionId,
      model: FRONTIER_MODEL,
      decision,
      diy: DIY,
      streamTurn,
      workspace,
      hostHandlers: {
        phoneScreenAct: async () => ({
          ok: false,
          code: 'CASHIER_HARD_FENCE_BLOCKED',
          hint: 'WeChat Pay sheet detected; hand off to owner.',
        }),
        onCheckpointCreated: (cp) => { persistedCheckpoints.push(cp); },
        drainSteerMessages: () => parentSteers.splice(0).map((content) => ({ role: 'user', content })),
        onTodoUpdate: (t) => { parentTodos.push(t); },
      },
      onLoopEvent: (ev) => { loopEvents.push(ev); },
    });

    expect(res.ok).toBe(true);
    expect(res.pausedForApproval).toEqual({
      toolCallId: 'tc_checkout',
      code: 'CASHIER_HARD_FENCE_BLOCKED',
      reason: 'WeChat Pay sheet detected; hand off to owner.',
    });
    expect(parentTurn).toBe(1);
    expect(files.get('src/receipt.txt')).toBe('order=9001\ntotal=49.00\n');
    expect(res.workspaceFilesModified).toContain('src/receipt.txt');

    // Checkpoints normalized to parent sessionId in result, host handler, and SSE bridge
    expect(res.checkpoints?.length).toBeGreaterThanOrEqual(1);
    const receiptCp = res.checkpoints?.find((cp) => cp.filePath === 'src/receipt.txt');
    expect(receiptCp?.sessionId).toBe(parentSessionId);

    expect(persistedCheckpoints.length).toBeGreaterThanOrEqual(1);
    expect(persistedCheckpoints.every((cp) => cp.sessionId === parentSessionId)).toBe(true);

    const cpEvents = loopEvents.filter((ev) => ev.type === 'checkpoint_created');
    expect(cpEvents).toHaveLength(1);
    expect(cpEvents[0]?.sessionId).toBe(parentSessionId);
    if (cpEvents[0]?.type === 'checkpoint_created') {
      expect(cpEvents[0].checkpoint.sessionId).toBe(parentSessionId);
      expect(cpEvents[0].checkpoint.filePath).toBe('src/receipt.txt');
    }

    // Exactly one authoritative approval_needed and one run_done on parent sessionId
    const approvalEvents = loopEvents.filter((ev) => ev.type === 'approval_needed');
    expect(approvalEvents).toHaveLength(1);
    expect(approvalEvents[0]).toMatchObject({
      type: 'approval_needed',
      sessionId: parentSessionId,
      toolCallId: 'tc_checkout',
      toolName: 'delegate_subagent',
      code: 'CASHIER_HARD_FENCE_BLOCKED',
    });

    const runDoneEvents = loopEvents.filter((ev) => ev.type === 'run_done');
    expect(runDoneEvents).toHaveLength(1);
    expect(runDoneEvents[0]?.sessionId).toBe(parentSessionId);

    // Noisy child text_delta events must stay isolated from parent onLoopEvent
    const leakedDeltas = loopEvents.filter(
      (ev) => ev.type === 'text_delta' && ev.delta.includes('child-noisy-delta'),
    );
    expect(leakedDeltas).toHaveLength(0);

    // Parent entries mark delegate_subagent as blocked and record approval_gate
    const delegateResultEntry = res.entries.find(
      (e) => e.kind === 'tool_result' && e.toolCallId === 'tc_checkout',
    );
    expect(delegateResultEntry?.toolStatus).toBe('blocked');
    const serializedPayload = JSON.parse(delegateResultEntry?.content ?? '{}') as {
      ok?: boolean;
      pausedForApproval?: { code?: string };
    };
    expect(serializedPayload.ok).toBe(false);
    expect(serializedPayload.pausedForApproval?.code).toBe('CASHIER_HARD_FENCE_BLOCKED');

    const approvalGateEntry = res.entries.find(
      (e) => e.kind === 'approval_gate' && e.toolCallId === 'tc_checkout',
    );
    expect(approvalGateEntry?.toolStatus).toBe('blocked');
    expect(approvalGateEntry?.title).toContain('CASHIER_HARD_FENCE_BLOCKED');

    // Child remained isolated from parent steer queue and todo callback
    expect(parentSteers).toEqual(['keep-this-steer-for-parent']);
    expect(parentTodos).toHaveLength(0);
  });

  it('merges normalized child checkpoints into parent result on both completed and failed subagent runs', async () => {
    const { workspace } = makeMemWorkspace();
    const parentSessionId = 'sess-cp-merge';
    const decision = routeTaskAndModel(
      FRONTIER_MODEL,
      analyzeTaskPrompt('Edit files via subagents', 'desktop'),
      { ...DIY, defaultExecutionPlane: 'workstation-remote' },
      'pi-sovereign',
    );

    const persistedCheckpoints: FileCheckpointRecord[] = [];
    const loopEvents: RunStreamSseEvent[] = [];
    let parentTurn = 0;
    const childTurnsBySession = new Map<string, number>();

    const streamTurn: WireStreamFn = async (req) => {
      if (req.sessionId.includes('-sub-')) {
        const turn = (childTurnsBySession.get(req.sessionId) ?? 0) + 1;
        childTurnsBySession.set(req.sessionId, turn);
        const isFailingWorker = req.messages.some(
          (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('FAIL_AFTER_WRITE'),
        );
        if (turn === 1) {
          const targetPath = isFailingWorker ? 'src/partial.ts' : 'src/completed.ts';
          return {
            ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use',
            thinking: '', text: '',
            toolCalls: [
              {
                id: `cw_${targetPath}`,
                name: 'write_file',
                input: { path: targetPath, content: `export const file = '${targetPath}';\n` },
                inputJson: JSON.stringify({ path: targetPath, content: `export const file = '${targetPath}';\n` }),
              },
            ],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: 'anthropic', ttftMs: 2,
            usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        }
        if (isFailingWorker) {
          return {
            ok: false, protocolUsed: 'anthropic-messages', stopReason: 'error',
            thinking: '', text: '', toolCalls: [],
            resolvedModel: FRONTIER_MODEL.id, resolvedProvider: 'anthropic', ttftMs: 2,
            usage: { inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
            errorMessage: 'Simulated child wire failure',
          };
        }
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn',
          thinking: '', text: 'Wrote src/completed.ts successfully.', toolCalls: [],
          resolvedModel: FRONTIER_MODEL.id, resolvedProvider: 'anthropic', ttftMs: 2,
          usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }

      parentTurn += 1;
      if (parentTurn === 1) {
        return {
          ok: true, protocolUsed: 'anthropic-messages', stopReason: 'tool_use',
          thinking: '', text: '',
          toolCalls: [
            {
              id: 'tc_sub_ok',
              name: 'delegate_subagent',
              input: { role: 'WriterOK', task: 'Write src/completed.ts', readonly: false },
              inputJson: JSON.stringify({ role: 'WriterOK', task: 'Write src/completed.ts', readonly: false }),
            },
            {
              id: 'tc_sub_fail',
              name: 'delegate_subagent',
              input: { role: 'WriterFail', task: 'FAIL_AFTER_WRITE src/partial.ts', readonly: false },
              inputJson: JSON.stringify({ role: 'WriterFail', task: 'FAIL_AFTER_WRITE src/partial.ts', readonly: false }),
            },
          ],
          resolvedModel: FRONTIER_MODEL.id, resolvedProvider: 'anthropic', ttftMs: 2,
          usage: { inputTokens: 15, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn',
        thinking: '', text: 'Finished both subagents.', toolCalls: [],
        resolvedModel: FRONTIER_MODEL.id, resolvedProvider: 'anthropic', ttftMs: 2,
        usage: { inputTokens: 15, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const res = await runAdaptiveAgentLoop({
      prompt: 'Run two writable subagents',
      sessionId: parentSessionId,
      model: FRONTIER_MODEL,
      decision,
      diy: { ...DIY, defaultExecutionPlane: 'workstation-remote' },
      streamTurn,
      workspace,
      onCheckpointCreated: (cp) => { persistedCheckpoints.push(cp); },
      onLoopEvent: (ev) => { loopEvents.push(ev); },
    });

    expect(res.ok).toBe(true);
    expect(res.pausedForApproval).toBeUndefined();
    expect(res.checkpoints?.map((cp) => cp.filePath)).toEqual(['src/completed.ts', 'src/partial.ts']);
    expect(res.checkpoints?.every((cp) => cp.sessionId === parentSessionId)).toBe(true);
    expect(persistedCheckpoints.map((cp) => cp.filePath)).toEqual(['src/completed.ts', 'src/partial.ts']);
    expect(persistedCheckpoints.every((cp) => cp.sessionId === parentSessionId)).toBe(true);
    expect(loopEvents.filter((ev) => ev.type === 'checkpoint_created')).toHaveLength(2);
  });

  it('isolates rejecting Wave 1 workers in executeLiveOmoDagPrelude so sibling reports feed contextBrief', async () => {
    const { workspace } = makeMemWorkspace({ 'src/index.ts': 'export const ok = true;\n' });
    const desktopDiy: OsmatDiyProfile = { ...DIY, defaultExecutionPlane: 'workstation-remote' };
    const decision = routeTaskAndModel(
      FAST_MODEL,
      analyzeTaskPrompt('Refactor multi-module architecture with verification', 'desktop'),
      desktopDiy,
      'omo-dag',
    );

    const appended: Array<Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>> = [];
    const streamTurn: WireStreamFn = async (req) => {
      const userText = req.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
      if (userText.includes('Explore the workspace structure')) {
        throw new Error('Simulated explore worker crash');
      }
      return {
        ok: true, protocolUsed: 'anthropic-messages', stopReason: 'end_turn',
        thinking: '', text: 'Healthy quick worker report: baseline constraints verified.',
        toolCalls: [], resolvedModel: req.model.id, resolvedProvider: req.model.provider, ttftMs: 3,
        usage: { inputTokens: 12, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const prelude = await executeLiveOmoDagPrelude({
      options: {
        prompt: 'Refactor multi-module architecture with verification',
        sessionId: 'sess-dag-isolation',
        model: FAST_MODEL,
        availableModels: [FAST_MODEL, FRONTIER_MODEL],
        decision,
        diy: desktopDiy,
        streamTurn,
        workspace,
      },
      parentHostHandlers: {},
      sessionAllowedTools: new Set<string>(),
      surface: 'desktop',
      appendEntry: (partial) => {
        appended.push(partial);
        return {
          id: `e-${appended.length}`,
          parentId: null,
          timestamp: '2026-12-21T00:00:00.000Z',
          harnessMode: 'omo-dag',
          ...partial,
        };
      },
      runLoop: runAdaptiveAgentLoop,
    });

    expect(prelude).not.toBeNull();
    const exploreNode = prelude!.nodes.find((n) => n.id === 'dag-explore');
    const quickNode = prelude!.nodes.find((n) => n.id === 'dag-quick');
    const deepNode = prelude!.nodes.find((n) => n.id === 'dag-deep-low');

    expect(exploreNode?.status).toBe('failed');
    expect(exploreNode?.summary).toContain('Simulated explore worker crash');
    expect(quickNode?.status).toBe('completed');
    expect(deepNode?.status).toBe('running');
    expect(prelude!.contextBrief).toContain('Healthy quick worker report: baseline constraints verified.');
    expect(prelude!.contextBrief).toContain('Simulated explore worker crash');
  });
});
