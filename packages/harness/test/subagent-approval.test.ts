import { describe, expect, it } from 'vitest';
import type {
  LiveLoopEvent,
  ModelDescriptor,
  OsmatDiyProfile,
  WireStreamFn,
  WireToolCall,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';
import {
  executeDelegatedSubagentForLoop,
  runIsolatedDelegatedSubagent,
} from '../src/agent-loop-subagents.js';

/**
 * Behavioral regression tests for subagent session approval propagation,
 * pre-tool denial audit propagation, and hard security fence preservation.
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
  reasoning: false,
  supportedEfforts: ['low', 'medium'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

function makeDiy(overrides?: Partial<OsmatDiyProfile>): OsmatDiyProfile {
  return {
    profileName: 'Subagent Approval Regression',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'workstation-remote',
    defaultHarnessMode: 'pi-sovereign',
    liveApiEndpoint: 'http://127.0.0.1:3425/v1',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: false,
    enableHashlineOnWeakModels: false,
    customSystemPreamble: 'Maintain strict LF line endings.',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
    ...overrides,
  };
}

function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

function makeTurnResult(partial: Partial<WireTurnResult>): WireTurnResult {
  return {
    ok: true,
    protocolUsed: 'anthropic-messages',
    stopReason: partial.toolCalls && partial.toolCalls.length > 0 ? 'tool_use' : 'end_turn',
    text: '',
    thinking: '',
    toolCalls: [],
    resolvedModel: FRONTIER_MODEL.id,
    resolvedProvider: FRONTIER_MODEL.provider,
    ttftMs: 5,
    usage: { inputTokens: 20, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ...partial,
  };
}

function createMemoryWorkspace(seed: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(seed));
  const shellCalls: string[] = [];
  const workspace: WorkspaceOperations = {
    rootDir: '/mock-workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, content]) => ({
        path,
        sizeBytes: content.length,
        updatedAt: '2026-12-24T00:00:00.000Z',
        lineCount: content.split('\n').length,
      }));
    },
    async readFile({ path }) {
      const content = files.get(path);
      if (content === undefined) {
        return {
          ok: false, path, content: '', totalLines: 0, returnedLines: 0,
          startLine: 1, endLine: 0, truncated: false, lineEnding: 'LF',
          readToken: '', error: `ENOENT: "${path}"`,
        };
      }
      return {
        ok: true, path, content, totalLines: content.split('\n').length,
        returnedLines: content.split('\n').length, startLine: 1,
        endLine: content.split('\n').length, truncated: false, lineEnding: 'LF',
        readToken: 'rtok-1',
      };
    },
    async writeFile({ path, content }) {
      const existed = files.has(path);
      files.set(path, content);
      return {
        ok: true, path, created: !existed, bytesWritten: content.length,
        lineCount: content.split('\n').length, lineEnding: 'LF',
        diffStat: { additions: content.split('\n').length, deletions: 0, patch: '' },
        nextReadToken: 'rtok-w',
      };
    },
    async editFile() {
      return {
        ok: false, path: '', lineEndingPreserved: 'LF',
        diffStat: { additions: 0, deletions: 0, patch: '' }, error: 'unused',
      };
    },
    async deleteFile({ path }) {
      const beforeContent = files.get(path) ?? '';
      const existed = files.delete(path);
      return {
        ok: existed, path, existedBefore: existed, beforeContent,
        ...(existed ? {} : { error: `ENOENT: "${path}"` }),
      };
    },
    async execShell({ command }) {
      shellCalls.push(command);
      return {
        ok: true, command, exitCode: 0, stdout: 'ok', stderr: '',
        durationMs: 2, truncated: false, timedOut: false, treeKilled: false, windowsHideApplied: true,
      };
    },
  };
  return { workspace, files, shellCalls };
}

function hasUserPrompt(req: Parameters<WireStreamFn>[0], needle: string): boolean {
  return req.messages.some(
    (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes(needle),
  );
}

describe('@osmat/harness — subagent session approval & denial audit propagation', () => {
  it('propagates allowInSession from a writable subagent to sibling subagent and parent without duplicate persistence callbacks', async () => {
    const diy = makeDiy();
    const prompt = 'Delegate two writable subagents and then write a summary file from parent';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const { workspace, files } = createMemoryWorkspace();

    const promptedTools: string[] = [];
    const persistedTools: string[] = [];
    let parentTurn = 0;
    let sub1Turn = 0;
    let sub2Turn = 0;

    const streamTurn: WireStreamFn = async (req) => {
      if (hasUserPrompt(req, 'TASK_SUB_1')) {
        sub1Turn += 1;
        if (sub1Turn === 1) {
          return makeTurnResult({
            toolCalls: [makeCall('sub1_write', 'write_file', { path: 'a.txt', content: 'from sub1\n' })],
          });
        }
        return makeTurnResult({ text: 'sub1 wrote a.txt' });
      }
      if (hasUserPrompt(req, 'TASK_SUB_2')) {
        sub2Turn += 1;
        if (sub2Turn === 1) {
          return makeTurnResult({
            toolCalls: [makeCall('sub2_write', 'write_file', { path: 'b.txt', content: 'from sub2\n' })],
          });
        }
        return makeTurnResult({ text: 'sub2 wrote b.txt' });
      }
      parentTurn += 1;
      if (parentTurn === 1) {
        return makeTurnResult({
          toolCalls: [
            makeCall('call_sub_1', 'delegate_subagent', { role: 'WriterA', task: 'TASK_SUB_1', readonly: false }),
            makeCall('call_sub_2', 'delegate_subagent', { role: 'WriterB', task: 'TASK_SUB_2', readonly: false }),
          ],
        });
      }
      if (parentTurn === 2) {
        return makeTurnResult({
          toolCalls: [makeCall('parent_write', 'write_file', { path: 'summary.txt', content: 'from parent\n' })],
        });
      }
      return makeTurnResult({ text: 'All three files written.' });
    };

    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-sub-allow',
      prompt,
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      permissionPolicy: 'strict',
      sessionAllowedTools: ['delegate_subagent'],
      awaitToolApproval: async (req) => {
        promptedTools.push(req.toolName);
        return { approved: true, allowInSession: true };
      },
      onAllowToolInSession: (toolName) => {
        persistedTools.push(toolName);
      },
    });

    expect(result.ok).toBe(true);
    expect(files.get('a.txt')).toBe('from sub1\n');
    expect(files.get('b.txt')).toBe('from sub2\n');
    expect(files.get('summary.txt')).toBe('from parent\n');
    expect(promptedTools).toEqual(['write_file']);
    expect(persistedTools).toEqual(['write_file']);
  });

  it('deduplicates onAllowToolInSession callbacks across concurrent subagents sharing sessionAllowedTools', async () => {
    const diy = makeDiy();
    const prompt = 'Run two concurrent subagents that grant the same tool in session';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace();

    const sharedAllowed = new Set<string>();
    const persistedTools: string[] = [];
    const parentOptions = {
      sessionId: 'sess-concurrent-dedup',
      prompt,
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn: async () => makeTurnResult({ text: 'unused' }),
      onAllowToolInSession: (toolName: string) => {
        persistedTools.push(toolName);
      },
    };

    const runLoop = async (opts: Parameters<typeof runAdaptiveAgentLoop>[0]) => {
      await Promise.resolve();
      opts.onAllowToolInSession?.('write_file');
      opts.onAllowToolInSession?.('write_file');
      return {
        ok: true,
        usedLiveWire: true,
        ttftMs: 1,
        harnessMode: 'pi-sovereign' as const,
        resolvedModel: FRONTIER_MODEL.id,
        resolvedProvider: FRONTIER_MODEL.provider,
        protocolUsed: 'anthropic-messages' as const,
        turnsExecuted: 1,
        entries: [],
        todos: [],
        totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        compactionsTriggered: 0,
        guardsTriggered: [],
        workspaceFilesModified: [],
        activeLeafId: null,
      };
    };

    await Promise.all([
      runIsolatedDelegatedSubagent({
        call: makeCall('call_c1', 'delegate_subagent', { role: 'Scout1', task: 'S1', readonly: true }),
        parentOptions,
        parentHostHandlers: {},
        sessionAllowedTools: sharedAllowed,
        subagentDepth: 0,
        maxTurns: 8,
        runLoop,
      }),
      runIsolatedDelegatedSubagent({
        call: makeCall('call_c2', 'delegate_subagent', { role: 'Scout2', task: 'S2', readonly: true }),
        parentOptions,
        parentHostHandlers: {},
        sessionAllowedTools: sharedAllowed,
        subagentDepth: 0,
        maxTurns: 8,
        runLoop,
      }),
    ]);

    expect(sharedAllowed.has('write_file')).toBe(true);
    expect(persistedTools).toEqual(['write_file']);
  });

  it('preserves workspace state and records attributed approval_gate denial audit in parent transcript', async () => {
    const diy = makeDiy();
    const prompt = 'Ask subagent to clean up keep.txt';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const { workspace, files } = createMemoryWorkspace({ 'keep.txt': 'do not delete\n' });

    let parentTurn = 0;
    let childTurn = 0;

    const streamTurn: WireStreamFn = async (req) => {
      if (hasUserPrompt(req, 'CLEAN_KEEP_FILE')) {
        childTurn += 1;
        if (childTurn === 1) {
          return makeTurnResult({
            toolCalls: [makeCall('child_del_1', 'delete_file', { path: 'keep.txt' })],
          });
        }
        return makeTurnResult({ text: 'Deletion was declined by the user.' });
      }
      parentTurn += 1;
      if (parentTurn === 1) {
        return makeTurnResult({
          toolCalls: [
            makeCall('call_cleaner_1', 'delegate_subagent', {
              role: 'CleanupSpecialist',
              task: 'CLEAN_KEEP_FILE',
              readonly: false,
            }),
          ],
        });
      }
      return makeTurnResult({ text: 'Kept keep.txt untouched as requested.' });
    };

    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-sub-deny',
      prompt,
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      permissionPolicy: 'strict',
      sessionAllowedTools: ['delegate_subagent'],
      awaitToolApproval: async (req) => {
        if (req.toolName === 'delete_file') {
          return { approved: false, reason: 'keep.txt is protected' };
        }
        return { approved: true };
      },
    });

    expect(result.ok).toBe(true);
    expect(files.get('keep.txt')).toBe('do not delete\n');
    const denialEntries = result.entries.filter((e) => e.kind === 'approval_gate');
    expect(denialEntries).toHaveLength(1);
    const denial = denialEntries[0]!;
    expect(denial.title).toContain('CleanupSpecialist');
    expect(denial.title).toContain('call_cleaner_1');
    expect(denial.toolCallId).toBe('child_del_1');
    expect(denial.toolName).toBe('delete_file');
    expect(denial.toolStatus).toBe('blocked');
    expect(denial.content).toBe('[USER_DENIED_APPROVAL] keep.txt is protected');
  });

  it('still requires manual confirmation for CATASTROPHIC_SHELL_RE even after exec_shell allowInSession', async () => {
    const diy = makeDiy();
    const prompt = 'Allow exec_shell in subagent then attempt catastrophic shell command';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const { workspace, shellCalls } = createMemoryWorkspace();

    const approvalCodes: string[] = [];
    let parentTurn = 0;
    let childTurn = 0;

    const streamTurn: WireStreamFn = async (req) => {
      if (hasUserPrompt(req, 'RUN_SAFE_CMD')) {
        childTurn += 1;
        if (childTurn === 1) {
          return makeTurnResult({
            toolCalls: [makeCall('child_sh_safe', 'exec_shell', { command: 'echo safe' })],
          });
        }
        return makeTurnResult({ text: 'Safe command ran.' });
      }
      parentTurn += 1;
      if (parentTurn === 1) {
        return makeTurnResult({
          toolCalls: [
            makeCall('call_sh_sub', 'delegate_subagent', { role: 'Runner', task: 'RUN_SAFE_CMD', readonly: false }),
          ],
        });
      }
      if (parentTurn === 2) {
        return makeTurnResult({
          toolCalls: [makeCall('parent_sh_cat', 'exec_shell', { command: 'rm -rf /' })],
        });
      }
      return makeTurnResult({ text: 'Stopped before destructive command.' });
    };

    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-catastrophic',
      prompt,
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      permissionPolicy: 'strict',
      sessionAllowedTools: ['delegate_subagent'],
      awaitToolApproval: async (req) => {
        approvalCodes.push(req.code);
        if (req.code === 'CATASTROPHIC_SHELL_COMMAND') {
          return { approved: false, reason: 'Blocked catastrophic command' };
        }
        return { approved: true, allowInSession: true };
      },
    });

    expect(result.ok).toBe(true);
    expect(approvalCodes).toEqual(['STRICT_MODE_APPROVAL', 'CATASTROPHIC_SHELL_COMMAND']);
    expect(shellCalls).toEqual(['echo safe']);
  });

  it('hard-pauses on CASHIER_HARD_FENCE_BLOCKED inside a subagent without duplicating approval_gate entries', async () => {
    const diy = makeDiy();
    const prompt = 'Delegate phone checkout step to subagent';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace();

    let parentTurn = 0;
    let childTurn = 0;

    const streamTurn: WireStreamFn = async (req) => {
      if (hasUserPrompt(req, 'PAY_ON_PHONE')) {
        childTurn += 1;
        if (childTurn === 1) {
          return makeTurnResult({
            toolCalls: [makeCall('child_pay_1', 'phone_screen_act', { actions: ['tap 立即支付'] })],
          });
        }
        return makeTurnResult({ text: 'unreachable after hard pause' });
      }
      parentTurn += 1;
      if (parentTurn === 1) {
        return makeTurnResult({
          toolCalls: [
            makeCall('call_phone_sub', 'delegate_subagent', { role: 'Shopper', task: 'PAY_ON_PHONE', readonly: false }),
          ],
        });
      }
      return makeTurnResult({ text: 'unreachable after hard pause' });
    };

    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-cashier-fence',
      prompt,
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      permissionPolicy: 'auto',
      sessionAllowedTools: ['delegate_subagent', 'phone_screen_act'],
      hostCapabilities: { platform: 'linux', workspaceRoot: '/mock-workspace', adbDevicesCount: 1 },
      awaitToolApproval: async () => ({ approved: true, allowInSession: true }),
    });

    expect(result.pausedForApproval?.code).toBe('CASHIER_HARD_FENCE_BLOCKED');
    const gateEntries = result.entries.filter((e) => e.kind === 'approval_gate');
    expect(gateEntries).toHaveLength(1);
    expect(gateEntries[0]!.title).toBe('Approval Gate (CASHIER_HARD_FENCE_BLOCKED)');
  });

  it('converts a single readonly subagent rejection into a failed tool_end and lets parent finish cleanly', async () => {
    const diy = makeDiy();
    const prompt = 'Delegate a single readonly subagent that hits an upstream 502';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace();

    const loopEvents: LiveLoopEvent[] = [];
    let parentTurn = 0;

    const streamTurn: WireStreamFn = async (req) => {
      if (hasUserPrompt(req, 'READONLY_FAIL_502')) {
        throw new Error('child upstream 502');
      }
      parentTurn += 1;
      if (parentTurn === 1) {
        return makeTurnResult({
          toolCalls: [
            makeCall('call_ro_fail', 'delegate_subagent', {
              role: 'Scout',
              task: 'READONLY_FAIL_502',
              readonly: true,
            }),
          ],
        });
      }
      return makeTurnResult({ text: 'Recovered from subagent failure.' });
    };

    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-ro-subagent-reject',
      prompt,
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      permissionPolicy: 'auto',
      onLoopEvent: (event) => {
        loopEvents.push(event);
      },
    });

    expect(result.ok).toBe(true);
    const toolEnds = loopEvents.filter(
      (e): e is Extract<LiveLoopEvent, { type: 'tool_end' }> => e.type === 'tool_end' && e.toolCallId === 'call_ro_fail',
    );
    expect(toolEnds).toHaveLength(1);
    expect(toolEnds[0]!.status).toBe('failed');
    expect(toolEnds[0]!.isError).toBe(true);
    expect(toolEnds[0]!.outputPreview).toContain('child upstream 502');

    const toolResults = result.entries.filter((e) => e.kind === 'tool_result' && e.toolCallId === 'call_ro_fail');
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]!.toolStatus).toBe('failed');
    expect(JSON.parse(toolResults[0]!.content)).toEqual({ ok: false, error: 'child upstream 502' });
  });

  it('clears readTokensByPath and lastKnownContentByPath when a writable subagent rejects and lets parent recover', async () => {
    const diy = makeDiy({ forcedGuards: ['read-before-write-lock'] });
    const prompt = 'Read target.txt, delegate a writable subagent that fails, then recover';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace({ 'target.txt': 'hello world\n' });

    const lastKnownContentByPath = new Map<string, string>([['target.txt', 'hello world\n']]);
    const readTokensByPath = new Map<string, string>([['target.txt', 'rtok-1']]);
    const directRes = await executeDelegatedSubagentForLoop({
      call: makeCall('call_rw_direct', 'delegate_subagent', {
        role: 'Editor',
        task: 'WRITABLE_FAIL',
        readonly: false,
      }),
      callIdx: 0,
      consumedSubagentIndices: new Set<number>(),
      parentOptions: {
        sessionId: 'sess-rw-direct',
        prompt,
        model: FRONTIER_MODEL,
        decision,
        diy,
        workspace,
        streamTurn: async () => makeTurnResult({ text: 'unused' }),
      },
      parentHostHandlers: {},
      sessionAllowedTools: new Set<string>(),
      subagentDepth: 0,
      maxTurns: 8,
      runLoop: async () => {
        throw new Error('writable child crashed');
      },
      lastKnownContentByPath,
      readTokensByPath,
      totalUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      recordModified: () => {},
      recordGuard: () => {},
      checkpoints: [],
      appendEntry: (partial) => ({
        ...partial,
        id: 'e1',
        parentId: null,
        timestamp: '2026-12-25T00:00:00.000Z',
        harnessMode: 'pi-sovereign',
      }),
    });

    expect(directRes.outcome.ok).toBe(false);
    expect(JSON.parse(directRes.outcome.content)).toEqual({ ok: false, error: 'writable child crashed' });
    expect(readTokensByPath.size).toBe(0);
    expect(lastKnownContentByPath.size).toBe(0);

    let parentTurn = 0;
    const streamTurn: WireStreamFn = async (req) => {
      if (hasUserPrompt(req, 'WRITABLE_FAIL_E2E')) {
        throw new Error('writable child upstream error');
      }
      parentTurn += 1;
      if (parentTurn === 1) {
        return makeTurnResult({
          toolCalls: [makeCall('parent_read', 'read_file', { path: 'target.txt' })],
        });
      }
      if (parentTurn === 2) {
        return makeTurnResult({
          toolCalls: [
            makeCall('call_rw_fail', 'delegate_subagent', {
              role: 'Editor',
              task: 'WRITABLE_FAIL_E2E',
              readonly: false,
            }),
          ],
        });
      }
      if (parentTurn === 3) {
        return makeTurnResult({
          toolCalls: [
            makeCall('parent_edit_stale', 'edit_file', {
              path: 'target.txt',
              oldText: 'hello',
              newText: 'hi',
            }),
          ],
        });
      }
      return makeTurnResult({ text: 'Parent recovered after re-read requirement.' });
    };

    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-rw-subagent-reject',
      prompt,
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      permissionPolicy: 'auto',
    });

    expect(result.ok).toBe(true);
    expect(result.guardsTriggered).toContain('read-before-write-lock');
  });

  it('resolves runIsolatedDelegatedSubagent to a structured failure when runLoop throws', async () => {
    const diy = makeDiy();
    const prompt = 'Direct subagent rejection test';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace();

    const outcome = await runIsolatedDelegatedSubagent({
      call: makeCall('call_direct_reject', 'delegate_subagent', {
        role: 'Analyst',
        task: 'DIRECT_THROW',
        readonly: true,
      }),
      parentOptions: {
        sessionId: 'sess-direct-reject',
        prompt,
        model: FRONTIER_MODEL,
        decision,
        diy,
        workspace,
        streamTurn: async () => makeTurnResult({ text: 'unused' }),
      },
      parentHostHandlers: {},
      sessionAllowedTools: new Set<string>(),
      subagentDepth: 0,
      maxTurns: 8,
      runLoop: async () => {
        throw new Error('child loop exploded');
      },
    });

    expect(outcome.ok).toBe(false);
    expect(JSON.parse(outcome.content)).toEqual({ ok: false, error: 'child loop exploded' });
  });

  it('settles tool_end as failed before finishAborted on parent abort during a rejecting subagent', async () => {
    const diy = makeDiy();
    const prompt = 'Abort parent while delegated subagent is running';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace();

    const controller = new AbortController();
    const loopEvents: LiveLoopEvent[] = [];
    let parentTurn = 0;

    const streamTurn: WireStreamFn = async (req) => {
      if (hasUserPrompt(req, 'ABORT_CHILD')) {
        controller.abort();
        throw new Error('Request aborted');
      }
      parentTurn += 1;
      if (parentTurn === 1) {
        return makeTurnResult({
          toolCalls: [
            makeCall('call_abort_sub', 'delegate_subagent', {
              role: 'Scout',
              task: 'ABORT_CHILD',
              readonly: true,
            }),
          ],
        });
      }
      return makeTurnResult({ text: 'unreachable after abort' });
    };

    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess-subagent-abort',
      prompt,
      model: FRONTIER_MODEL,
      decision,
      diy,
      workspace,
      streamTurn,
      permissionPolicy: 'auto',
      signal: controller.signal,
      onLoopEvent: (event) => {
        loopEvents.push(event);
      },
    });

    expect(result.ok).toBe(false);
    const abortToolEndIdx = loopEvents.findIndex(
      (e) => e.type === 'tool_end' && e.toolCallId === 'call_abort_sub',
    );
    expect(abortToolEndIdx).toBeGreaterThan(-1);
    expect(loopEvents[abortToolEndIdx]).toMatchObject({
      type: 'tool_end',
      toolCallId: 'call_abort_sub',
      status: 'failed',
      isError: true,
    });
    const runErrors = loopEvents.filter(
      (e): e is Extract<LiveLoopEvent, { type: 'run_error' }> => e.type === 'run_error',
    );
    expect(runErrors).toHaveLength(1);
    expect(runErrors[0]!.aborted).toBe(true);
    expect(abortToolEndIdx).toBeLessThan(loopEvents.findIndex((e) => e.type === 'run_error'));
  });
});
