/**
 * Regression tests for early `signal?.aborted` guard at `runAdaptiveAgentLoop` entry.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  RunStreamSseEvent,
  SessionTreeEntry,
  WireStreamFn,
  WorkspaceOperations,
} from '@osmat/protocol';
import {
  SessionPromptCache,
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
} from '../src/index.js';

const MODEL: ModelDescriptor = {
  id: 'claude-opus-4.6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 97,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image'], output: ['text'] },
  preferredWireApi: 'anthropic-messages',
};

const DIY: OsmatDiyProfile = {
  profileName: 'Pre-Aborted Entry Test',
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

const EMPTY_WORKSPACE: WorkspaceOperations = {
  rootDir: '/mock-workspace',
  async listFiles() { return []; },
  async readFile({ path }) {
    return {
      ok: false, path, content: '', totalLines: 0, returnedLines: 0,
      startLine: 1, endLine: 0, truncated: false, lineEnding: 'LF', readToken: '', error: 'ENOENT',
    };
  },
  async writeFile({ path }) { return { ok: false, path, bytesWritten: 0, created: false, readToken: '', error: 'readonly' }; },
  async editFile({ path }) { return { ok: false, path, replacements: 0, readToken: '', error: 'readonly' }; },
  async deleteFile({ path }) { return { ok: false, path, existed: false, error: 'readonly' }; },
  async execShell({ command }) {
    return { ok: false, command, cwd: '/mock-workspace', exitCode: 1, stdout: '', stderr: '', durationMs: 0, timedOut: false, error: 'disabled' };
  },
};

describe('runAdaptiveAgentLoop early abort entry guard', () => {
  it('returns aborted result immediately without mutating promptCache, appending entries, or emitting run_start/prompt_compiled', async () => {
    const ac = new AbortController();
    ac.abort();

    const promptCache = new SessionPromptCache();
    const priorEntry: SessionTreeEntry = {
      id: 'prior-1',
      parentId: null,
      timestamp: '2026-12-24T00:00:00.000Z',
      harnessMode: 'pi-sovereign',
      modelId: MODEL.id,
      kind: 'user',
      title: 'Prior',
      content: 'Earlier turn',
    };
    const priorEntries = [priorEntry];
    const events: RunStreamSseEvent[] = [];
    const appended: SessionTreeEntry[] = [];
    let streamCalls = 0;
    const streamTurn: WireStreamFn = async () => {
      streamCalls += 1;
      throw new Error('streamTurn must not be invoked when signal is already aborted');
    };

    const decision = routeTaskAndModel(MODEL, analyzeTaskPrompt('Hello', 'desktop'), DIY, 'pi-sovereign');
    const result = await runAdaptiveAgentLoop({
      prompt: 'Should not run',
      sessionId: 'sess-pre-aborted',
      model: MODEL,
      decision,
      diy: DIY,
      workspace: EMPTY_WORKSPACE,
      streamTurn,
      signal: ac.signal,
      promptCache,
      priorEntries,
      onEntry: (entry) => appended.push(entry),
      onLoopEvent: (ev) => events.push(ev),
    });

    expect(result.ok).toBe(false);
    expect(result.usedLiveWire).toBe(false);
    expect(result.turnsExecuted).toBe(0);
    expect(result.compiledPrompt).toBeUndefined();
    expect(result.entries).toEqual([priorEntry]);
    expect(priorEntries).toHaveLength(1);
    expect(appended).toHaveLength(0);
    expect(streamCalls).toBe(0);
    expect(promptCache.get('sess-pre-aborted')).toBeUndefined();
    expect(events).toEqual([
      expect.objectContaining({
        type: 'run_error',
        sessionId: 'sess-pre-aborted',
        turn: 0,
        aborted: true,
      }),
    ]);
  });
});
