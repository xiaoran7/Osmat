import { describe, expect, it } from 'vitest';
import type {
  HarnessDecision,
  ModelDescriptor,
  OsmatDiyProfile,
  SessionTreeEntry,
  WireStreamFn,
  WorkspaceOperations,
  WorkspaceShellResult,
} from '@osmat/protocol';
import {
  dispatchWorkspaceOrCodemodeTool,
  runAdaptiveAgentLoop,
} from '../src/index.js';
import { extractAgedCheckpointSignals } from '../src/checkpoint-extractor.js';

/**
 * Behavioral regression tests for surfacing `truncated=true` in `exec_shell` tool results.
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

const BASE_DECISION: HarnessDecision = {
  selectedMode: 'pi-sovereign',
  tier: 'frontier',
  complexityScore: 30,
  enabledGuards: [],
  hashlineEnabled: false,
  rationale: ['unit test'],
};

const BASE_DIY: OsmatDiyProfile = {
  profileName: 'Exec Shell Truncation Test',
  selfHostedSiteUrl: 'https://osmat.example.internal',
  defaultExecutionPlane: 'workstation-remote',
  defaultHarnessMode: 'auto',
  liveApiEndpoint: 'http://127.0.0.1:3425/v1',
  liveApiKey: 'test-key',
  compactionThresholdPct: 78,
  enableModelSelfCompaction: true,
  enableHashlineOnWeakModels: false,
  customSystemPreamble: 'Maintain strict LF line endings.',
  tierOverrides: {},
  forcedGuards: [],
  enabledPlugins: [],
};

function createShellWorkspace(shellResult: WorkspaceShellResult): WorkspaceOperations {
  return {
    rootDir: '/mock-workspace',
    async listFiles() {
      return [];
    },
    async readFile({ path }) {
      return {
        ok: false,
        path,
        content: '',
        totalLines: 0,
        returnedLines: 0,
        startLine: 1,
        endLine: 0,
        truncated: false,
        lineEnding: 'LF',
        readToken: '',
        error: `ENOENT: "${path}"`,
      };
    },
    async writeFile({ path }) {
      return {
        ok: false,
        path,
        bytesWritten: 0,
        created: false,
        lineEnding: 'LF',
        diffStat: { additions: 0, deletions: 0, patch: '' },
        nextReadToken: '',
        error: 'not implemented',
      };
    },
    async editFile({ path }) {
      return {
        ok: false,
        path,
        lineEndingPreserved: 'LF',
        diffStat: { additions: 0, deletions: 0, patch: '' },
        error: 'not implemented',
      };
    },
    async execShell() {
      return shellResult;
    },
  };
}

describe('exec_shell output header truncation marker', () => {
  it('keeps non-truncated exec_shell header byte-for-byte identical without truncated=false', async () => {
    const workspace = createShellWorkspace({
      ok: true,
      command: 'echo ok',
      exitCode: 0,
      stdout: 'ok\n',
      stderr: '',
      truncated: false,
      durationMs: 12,
      timedOut: false,
      treeKilled: false,
      windowsHideApplied: true,
    });

    const outcome = await dispatchWorkspaceOrCodemodeTool({
      call: { id: 'tc_plain', name: 'exec_shell', input: { command: 'echo ok' }, inputJson: '{"command":"echo ok"}' },
      decision: BASE_DECISION,
      workspace,
      readTokensByPath: new Map(),
    });

    expect(outcome.toolStatus).toBe('completed');
    expect(outcome.isError).toBe(false);
    expect(outcome.content).toBe('exitCode=0 durationMs=12\nstdout:\nok\n');
    expect(outcome.content).not.toContain('truncated=');
  });

  it('appends truncated=true on truncated single-stream and dual-stream results', async () => {
    const single = await dispatchWorkspaceOrCodemodeTool({
      call: { id: 'tc_single', name: 'exec_shell', input: { command: 'npm test' }, inputJson: '{"command":"npm test"}' },
      decision: BASE_DECISION,
      workspace: createShellWorkspace({
        ok: false,
        command: 'npm test',
        exitCode: 1,
        stdout: 'tail stdout line\n',
        stderr: '',
        truncated: true,
        durationMs: 42,
        timedOut: false,
        treeKilled: false,
        windowsHideApplied: true,
      }),
      readTokensByPath: new Map(),
    });

    expect(single.toolStatus).toBe('failed');
    expect(single.isError).toBe(true);
    expect(single.content).toBe('exitCode=1 durationMs=42 truncated=true\nstdout:\ntail stdout line\n');

    const dual = await dispatchWorkspaceOrCodemodeTool({
      call: { id: 'tc_dual', name: 'exec_shell', input: { command: 'npm run build' }, inputJson: '{"command":"npm run build"}' },
      decision: BASE_DECISION,
      workspace: createShellWorkspace({
        ok: true,
        command: 'npm run build',
        exitCode: 0,
        stdout: 'stdout tail\n',
        stderr: 'stderr tail\n',
        truncated: true,
        durationMs: 88,
        timedOut: false,
        treeKilled: false,
        windowsHideApplied: true,
      }),
      readTokensByPath: new Map(),
    });

    expect(dual.toolStatus).toBe('completed');
    expect(dual.isError).toBe(false);
    expect(dual.content).toBe('exitCode=0 durationMs=88 truncated=true\nstdout:\nstdout tail\n\nstderr:\nstderr tail\n');
  });

  it('appends truncated=true right after timedOut=true when both timeout and truncation occur', async () => {
    const outcome = await dispatchWorkspaceOrCodemodeTool({
      call: { id: 'tc_both', name: 'exec_shell', input: { command: 'node hang.mjs' }, inputJson: '{"command":"node hang.mjs"}' },
      decision: BASE_DECISION,
      workspace: createShellWorkspace({
        ok: false,
        command: 'node hang.mjs',
        exitCode: 124,
        stdout: 'partial tail output\n',
        stderr: '',
        truncated: true,
        durationMs: 500,
        timedOut: true,
        treeKilled: true,
        windowsHideApplied: true,
        error: 'Shell command timed out after 500ms',
      }),
      readTokensByPath: new Map(),
    });

    expect(outcome.toolStatus).toBe('failed');
    expect(outcome.isError).toBe(true);
    expect(outcome.content.split('\n')[0]).toBe('exitCode=124 durationMs=500 timedOut=true truncated=true');
    expect(outcome.content).toContain('error: Shell command timed out after 500ms');
  });

  it('preserves checkpoint-extractor exitCode parsing when truncated=true is present', () => {
    const branch: SessionTreeEntry[] = [
      {
        id: 'e1',
        parentId: null,
        timestamp: '2026-12-31T00:00:00.000Z',
        kind: 'user',
        harnessMode: 'pi-sovereign',
        content: 'Run tests',
      },
      {
        id: 'e2',
        parentId: 'e1',
        timestamp: '2026-12-31T00:00:01.000Z',
        kind: 'tool_call',
        harnessMode: 'pi-sovereign',
        toolName: 'exec_shell',
        toolCallId: 'tc_verify_1',
        toolInput: { command: 'npm test' },
        content: JSON.stringify({ command: 'npm test' }),
      },
      {
        id: 'e3',
        parentId: 'e2',
        timestamp: '2026-12-31T00:00:02.000Z',
        kind: 'tool_result',
        harnessMode: 'pi-sovereign',
        toolName: 'exec_shell',
        toolCallId: 'tc_verify_1',
        toolStatus: 'failed',
        isError: true,
        content: 'exitCode=1 durationMs=215 truncated=true\nstdout:\nFAIL src/foo.test.ts',
      },
    ];

    const signals = extractAgedCheckpointSignals({ oldEntries: branch, branch, firstUserId: 'e1' });
    expect(signals.pinnedDone.some((line) => line.includes('verify(exec_shell, fail): npm test -> exitCode=1 durationMs=215 truncated=true'))).toBe(true);
  });

  it('delivers truncated=true back to the model in runAdaptiveAgentLoop', async () => {
    const seenToolResults: string[] = [];
    let turn = 0;
    const streamTurn: WireStreamFn = async (req) => {
      turn += 1;
      for (const msg of req.messages) {
        if (msg.role === 'tool_result') seenToolResults.push(msg.content);
      }
      if (turn === 1) {
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'tool_use',
          thinking: '',
          text: '',
          toolCalls: [{ id: 'tc_loop_1', name: 'exec_shell', input: { command: 'npm test' }, inputJson: '{"command":"npm test"}' }],
          resolvedModel: req.model.id,
          resolvedProvider: req.model.provider,
          ttftMs: 1,
          usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return {
        ok: true,
        protocolUsed: 'anthropic-messages',
        stopReason: 'end_turn',
        thinking: '',
        text: 'Detected truncated output.',
        toolCalls: [],
        resolvedModel: req.model.id,
        resolvedProvider: req.model.provider,
        ttftMs: 1,
        usage: { inputTokens: 30, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    };

    const result = await runAdaptiveAgentLoop({
      sessionId: 'sess_trunc_loop',
      prompt: 'Run tests and inspect errors',
      model: FRONTIER_MODEL,
      decision: BASE_DECISION,
      diy: BASE_DIY,
      workspace: createShellWorkspace({
        ok: false,
        command: 'npm test',
        exitCode: 1,
        stdout: 'TAIL_LINE\n',
        stderr: '',
        truncated: true,
        durationMs: 33,
        timedOut: false,
        treeKilled: false,
        windowsHideApplied: true,
      }),
      streamTurn,
    });

    expect(result.ok).toBe(true);
    expect(result.entries.filter((e) => e.kind === 'assistant').at(-1)?.content).toBe('Detected truncated output.');
    expect(seenToolResults).toHaveLength(1);
    expect(seenToolResults[0]).toBe('exitCode=1 durationMs=33 truncated=true\nstdout:\nTAIL_LINE\n');
  });
});
