import { describe, expect, it } from 'vitest';
import {
  analyzeTaskPrompt,
  routeTaskAndModel,
  runAdaptiveAgentLoop,
  seedPriorMessages,
} from '../src/index.js';
import {
  evaluateContextCheckpointCall,
  prepareCheckpoint,
} from '../src/agent-context.js';
import {
  extractAgedCheckpointSignals,
  normalizeCompactionDoneItems,
  selectBoundedDoneItems,
} from '../src/checkpoint-extractor.js';
import type {
  ModelDescriptor,
  OsmatDiyProfile,
  SessionTreeEntry,
  TodoChecklistItem,
  WireStreamFn,
  WireToolCall,
  WireTurnRequest,
  WireTurnResult,
  WorkspaceOperations,
} from '@osmat/protocol';

const FRONTIER_MODEL: ModelDescriptor = {
  id: 'anthropic/claude-opus-4-6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 98,
  tierReasons: ['frontier'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  preferredWireApi: 'anthropic-messages',
  modalities: { input: ['text', 'image'], output: ['text'] },
};

function makeDiy(overrides: Partial<OsmatDiyProfile> = {}): OsmatDiyProfile {
  return {
    profileName: 'Test',
    selfHostedSiteUrl: 'https://osmat.example.test',
    defaultExecutionPlane: 'hybrid-auto',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: 'https://api.example.test',
    liveApiKey: 'test-key',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: [],
    ...overrides,
  };
}

function createMemoryWorkspace(initialFiles: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const workspace: WorkspaceOperations = {
    rootDir: '/mem-workspace',
    async listFiles() {
      return Array.from(files.entries()).map(([path, text]) => ({ path, sizeBytes: text.length }));
    },
    async readFile(req) {
      const content = files.get(req.path);
      if (content === undefined) return { ok: false, path: req.path, content: '', totalLines: 0, truncated: false, error: 'not found' };
      return { ok: true, path: req.path, content, totalLines: content.split('\n').length, truncated: false };
    },
    async writeFile(req) {
      files.set(req.path, req.content);
      return { ok: true, path: req.path, bytesWritten: req.content.length };
    },
    async editFile() {
      return { ok: false, path: '', replacements: 0, error: 'unused' };
    },
    async deleteFile(path) {
      files.delete(path);
      return { ok: true, path };
    },
    async execShell() {
      return { ok: true, exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1, timedOut: false };
    },
  };
  return { workspace, files };
}

function createScriptedStream(
  steps: Array<(req: WireTurnRequest) => Partial<WireTurnResult>>,
): { streamTurn: WireStreamFn; requests: WireTurnRequest[] } {
  const requests: WireTurnRequest[] = [];
  let idx = 0;
  const streamTurn: WireStreamFn = async (req) => {
    requests.push(req);
    const fn = steps[idx++];
    if (!fn) throw new Error(`Unexpected wire turn #${idx}`);
    const out = fn(req);
    return {
      ok: out.ok ?? true,
      protocolUsed: out.protocolUsed ?? FRONTIER_MODEL.preferredWireApi,
      stopReason: out.stopReason ?? (out.toolCalls?.length ? 'tool_use' : 'end_turn'),
      text: out.text ?? '',
      thinking: out.thinking ?? '',
      toolCalls: out.toolCalls ?? [],
      resolvedModel: out.resolvedModel ?? FRONTIER_MODEL.id,
      resolvedProvider: out.resolvedProvider ?? FRONTIER_MODEL.provider,
      ttftMs: out.ttftMs ?? 2,
      usage: out.usage ?? { inputTokens: 50, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ...(out.errorMessage ? { errorMessage: out.errorMessage } : {}),
    };
  };
  return { streamTurn, requests };
}

function makeCall(id: string, name: string, input: Record<string, unknown>): WireToolCall {
  return { id, name, input, inputJson: JSON.stringify(input) };
}

describe('structured deterministic checkpoint extractor & line-bounded carryover', () => {
  it('keeps tools skipped by a live steer blocked after /compact and reload', async () => {
    const diy = makeDiy({ compactionThresholdPct: 0 });
    const prompt = 'Review and test our changes';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace({ 'notes.txt': 'data '.repeat(1200) });
    const steers: string[] = [];
    const { streamTurn } = createScriptedStream([
      () => {
        steers.push('Stop testing');
        return { toolCalls: [
          makeCall('read', 'read_file', { path: 'notes.txt' }),
          makeCall('test', 'exec_shell', { command: 'npm test' }),
          makeCall('review', 'delegate_subagent', { role: 'Reviewer', task: 'Review changes' }),
        ] };
      },
      () => ({ text: 'Stopped.' }),
      () => ({ text: 'Ready.' }),
    ]);
    const options = {
      sessionId: 'steer-checkpoint', model: FRONTIER_MODEL, decision, diy, workspace, streamTurn,
      contextPolicy: { thresholdPct: 0, keepRecentTurns: 1 },
      drainSteerMessages: () => steers.splice(0).map((content) => ({ role: 'user' as const, content })),
    };
    const first = await runAdaptiveAgentLoop({ ...options, prompt });
    const next = await runAdaptiveAgentLoop({ ...options, prompt: 'New task', priorEntries: first.entries });
    const compact = await runAdaptiveAgentLoop({ ...options, prompt: '/compact', priorEntries: next.entries });
    expect(compact.compactionsTriggered).toBe(1);
    const summary = seedPriorMessages(compact.entries)[0]!.content;
    const reason = '[Skipped due to live user steer instruction (never started)]';
    expect(summary).toContain(`verify(exec_shell, blocked): npm test -> ${reason}`);
    expect(summary).toContain(`subagent(Specialist, blocked): ${reason}`);
  });

  it('retains partial work from a blocked subagent without reporting success', () => {
    const entry: SessionTreeEntry = {
      id: 'sub', parentId: null, timestamp: '2026-12-23T00:00:00Z', harnessMode: 'pi-sovereign',
      kind: 'tool_result', toolName: 'delegate_subagent', toolStatus: 'blocked',
      content: JSON.stringify({ role: 'Writer', report: 'Waiting for approval', filesModified: ['src/a.ts'] }),
    };
    const signals = extractAgedCheckpointSignals({ oldEntries: [entry], branch: [entry] });
    expect(signals.pinnedDone).toEqual(['subagent(Writer, blocked): Waiting for approval | files: src/a.ts']);
    expect(signals.modifiedFiles).toEqual(['src/a.ts']);
  });

  it('preserves subagent findings, modifiedFiles, verification receipts, mode_handoff decisions, and in_progress todos across double /compact and cold-start reload', async () => {
    const diy = makeDiy({ compactionThresholdPct: 0 });
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Audit auth refresh flow', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace({ 'src/auth/session.ts': 'export const ok = true;\n' });
    const pad = 'verbose audit trace context '.repeat(36);

    const priorEntries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-23T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: `Audit auth module and verify token refresh ${pad}` },
      {
        id: 'mh1', parentId: 'u1', timestamp: '2026-12-23T00:00:01Z', kind: 'mode_handoff', harnessMode: 'pi-sovereign',
        title: 'DAG Escalation (ESCALATE: deep-high)',
        content: 'Wave 1 detected complexity boundary -> escalated to deep-high (frontier-1): token rotation race across concurrent requests',
      },
      {
        id: 'a1', parentId: 'mh1', timestamp: '2026-12-23T00:00:02Z', kind: 'assistant', harnessMode: 'pi-sovereign',
        content: `Delegating specialist audit ${pad}`,
        toolCalls: [makeCall('tc_sub', 'delegate_subagent', { role: 'AuthAuditor', task: 'Audit token refresh', readonly: false })],
      },
      {
        id: 'tr_sub', parentId: 'a1', timestamp: '2026-12-23T00:00:03Z', kind: 'tool_result', harnessMode: 'pi-sovereign',
        toolCallId: 'tc_sub', toolName: 'delegate_subagent',
        content: JSON.stringify({
          ok: true,
          role: 'AuthAuditor',
          readonly: false,
          filesModified: ['src/auth/token-refresh.ts'],
          report: `SUBAGENT_JWT_RACE_FIXED: Added single-flight refresh lock in refreshAccessToken. ${pad}`,
          verification: 'vitest auth-refresh 12/12 passed',
        }),
      },
      {
        id: 'a2', parentId: 'tr_sub', timestamp: '2026-12-23T00:00:04Z', kind: 'assistant', harnessMode: 'pi-sovereign',
        content: `Running verification suite ${pad}`,
        toolCalls: [makeCall('tc_sh', 'exec_shell', { command: 'npx vitest run test/auth.test.ts' })],
      },
      {
        id: 'tr_sh', parentId: 'a2', timestamp: '2026-12-23T00:00:05Z', kind: 'tool_result', harnessMode: 'pi-sovereign',
        toolCallId: 'tc_sh', toolName: 'exec_shell',
        content: `exitCode=0 durationMs=380\nstdout:\nVERIFY_AUTH_SUITE_GREEN: 12 passed (12)\n${pad}`,
      },
      { id: 'u2', parentId: 'tr_sh', timestamp: '2026-12-23T00:00:06Z', kind: 'user', harnessMode: 'pi-sovereign', content: `Phase 2: wire refresh lock into middleware ${pad}` },
      { id: 'a3', parentId: 'u2', timestamp: '2026-12-23T00:00:07Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: `Phase 2 wiring complete ${pad}` },
      { id: 'u3', parentId: 'a3', timestamp: '2026-12-23T00:00:08Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Phase 3: prepare cleanup' },
      { id: 'a4', parentId: 'u3', timestamp: '2026-12-23T00:00:09Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Phase 3 ready' },
    ];
    const todos: TodoChecklistItem[] = [
      { id: 't1', title: 'Harden JWT refresh lock', status: 'in_progress' },
      { id: 't2', title: 'Add E2E regression tests', status: 'pending' },
      { id: 't3', title: 'Audit legacy cookie parser', status: 'completed' },
    ];

    const neverCallModel: WireStreamFn = async () => {
      throw new Error('Manual /compact must not call model');
    };

    const cp1Res = await runAdaptiveAgentLoop({
      sessionId: 'sess-structured-cp', prompt: '/compact keep auth race findings', model: FRONTIER_MODEL,
      decision, diy, workspace, priorEntries, initialTodos: todos,
      contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      streamTurn: neverCallModel,
    });
    expect(cp1Res.ok).toBe(true);
    expect(cp1Res.turnsExecuted).toBe(0);
    expect(cp1Res.compactionsTriggered).toBe(1);
    const cp1Entry = cp1Res.entries.findLast((e) => e.kind === 'compaction')!;
    expect(cp1Entry.compaction!.tokensAfter).toBeLessThan(cp1Entry.compaction!.tokensBefore);

    // Append more verbose turns so a second manual /compact compacts again and carries forward CP1
    const lastId1 = cp1Res.entries.at(-1)!.id;
    const entriesBeforeCp2: SessionTreeEntry[] = [
      ...cp1Res.entries,
      { id: 'u4', parentId: lastId1, timestamp: '2026-12-23T00:00:10Z', kind: 'user', harnessMode: 'pi-sovereign', content: `Phase 4 integration checks ${pad}` },
      { id: 'a5', parentId: 'u4', timestamp: '2026-12-23T00:00:11Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: `Phase 4 checks complete ${pad}` },
      { id: 'u5', parentId: 'a5', timestamp: '2026-12-23T00:00:12Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Phase 5 final polish' },
      { id: 'a6', parentId: 'u5', timestamp: '2026-12-23T00:00:13Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Phase 5 done' },
    ];

    const cp2Res = await runAdaptiveAgentLoop({
      sessionId: 'sess-structured-cp', prompt: '/compact keep phase 4 state', model: FRONTIER_MODEL,
      decision, diy, workspace, priorEntries: entriesBeforeCp2, initialTodos: todos,
      contextPolicy: { thresholdPct: 0, keepRecentTurns: 2 },
      streamTurn: neverCallModel,
    });
    expect(cp2Res.ok).toBe(true);
    expect(cp2Res.turnsExecuted).toBe(0);
    expect(cp2Res.compactionsTriggered).toBe(1);

    const cp2Entry = cp2Res.entries.findLast((e) => e.kind === 'compaction')!;
    const cp2 = cp2Entry.compaction!;
    expect(cp2.tokensAfter).toBeLessThan(cp2.tokensBefore);
    expect(cp2.done.length).toBeGreaterThan(1);
    expect(cp2.done.every((item) => !item.includes('\n'))).toBe(true);
    expect(new Set(cp2.done).size).toBe(cp2.done.length);
    // Every carried-forward pinned item from CP1 remains intact without mid-sentence character slicing
    for (const pinned of cp1Entry.compaction!.done.filter((d) => d.startsWith('subagent(') || d.startsWith('verify('))) {
      expect(cp2.done).toContain(pinned);
    }
    expect(cp2.modifiedFiles).toContain('src/auth/token-refresh.ts');
    expect(cp2.inProgress).toEqual(['Harden JWT refresh lock']);
    expect(cp2.keyDecisions.some((d) => d.includes('DAG Escalation') && d.includes('deep-high'))).toBe(true);
    expect(cp2.keyDecisions).toContain('Focus: keep auth race findings');
    expect(cp2.keyDecisions).toContain('Focus: keep phase 4 state');

    // Cold-start seedPriorMessages reload preserves all structured sections
    const coldMessages = seedPriorMessages(cp2Res.entries);
    const coldSummary = coldMessages[0]?.content ?? '';
    expect(coldSummary).toContain('Goal: Audit auth module and verify token refresh');
    expect(coldSummary).toContain('Key decisions:');
    expect(coldSummary).toContain('SUBAGENT_JWT_RACE_FIXED');
    expect(coldSummary).toContain('VERIFY_AUTH_SUITE_GREEN');
    expect(coldSummary).toContain('In progress: Harden JWT refresh lock');
    expect(coldSummary).toContain('Pending tasks: Add E2E regression tests (pending)');
    expect(coldSummary).toContain('Modified files: src/auth/token-refresh.ts');
  });

  it('prioritizes pinned subagent, verification, and error digests over generic conversational notes under tight carryover budgets', () => {
    const priorDone = [
      'subagent(Auditor, ok): Found race in refreshAccessToken | files: src/auth.ts',
      'verify(exec_shell, pass): npm test -> exitCode=0 ; 42 passed',
      'tool_error(edit_file): target anchor mismatch in src/router.ts',
      'user: generic chatter one that can be evicted when budget is tight',
      'assistant: generic reply two that can be evicted when budget is tight',
    ];
    const genericNew = [
      'user: generic chatter three that should also yield to pinned items',
      'assistant: generic reply four that should also yield to pinned items',
    ];

    const selected = selectBoundedDoneItems({
      priorDone,
      pinnedNew: [],
      genericNew,
      maxItems: 4,
      maxChars: 280,
    });

    expect(selected).toContain(priorDone[0]);
    expect(selected).toContain(priorDone[1]);
    expect(selected).toContain(priorDone[2]);
    // Every selected item is carried whole (never sliced mid-sentence)
    for (const item of selected) {
      expect([...priorDone, ...genericNew]).toContain(item);
    }
    expect(selected.length).toBeLessThanOrEqual(4);
  });

  it('upgrades legacy single-string newline-joined CompactionPayload.done cleanly without data loss', () => {
    const legacyCompactionEntry: SessionTreeEntry = {
      id: 'cp-legacy',
      parentId: null,
      timestamp: '2026-12-23T00:00:00Z',
      kind: 'compaction',
      harnessMode: 'pi-sovereign',
      content: 'Goal: Legacy migration\nassistant: legacy note',
      compaction: {
        trigger: 'manual',
        goal: 'Legacy migration',
        constraints: [],
        done: ['subagent(Legacy, ok): Audited db schema\nverify(exec_shell, pass): npm test -> exitCode=0\nassistant: Completed wave 1'],
        inProgress: [],
        keyDecisions: [],
        nextSteps: [],
        readFiles: ['src/db.ts'],
        modifiedFiles: ['src/db.ts'],
        tokensBefore: 1200,
        tokensAfter: 400,
        firstKeptEntryId: 'u2',
      },
    };
    expect(normalizeCompactionDoneItems(legacyCompactionEntry.compaction!.done)).toEqual([
      'subagent(Legacy, ok): Audited db schema',
      'verify(exec_shell, pass): npm test -> exitCode=0',
      'assistant: Completed wave 1',
    ]);

    const entries: SessionTreeEntry[] = [
      legacyCompactionEntry,
      { id: 'u2', parentId: 'cp-legacy', timestamp: '2026-12-23T00:00:01Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Continue migration step 2' },
      { id: 'a2', parentId: 'u2', timestamp: '2026-12-23T00:00:02Z', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'Migration step 2 done' },
      { id: 'u3', parentId: 'a2', timestamp: '2026-12-23T00:00:03Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Final step' },
    ];
    const staged = prepareCheckpoint({
      request: { trigger: 'manual', summary: '', goal: 'Legacy migration', keepRecentTurns: 1 },
      entries,
      leaf: 'u3',
      messages: [],
      system: [],
      protocol: 'openai-responses',
      currentPromptId: 'u3',
      currentPrompt: 'Final step',
      readFiles: new Set(['src/db.ts']),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    });

    expect(staged.compaction.done).toContain('subagent(Legacy, ok): Audited db schema');
    expect(staged.compaction.done).toContain('verify(exec_shell, pass): npm test -> exitCode=0');
    expect(staged.compaction.done).toContain('assistant: Completed wave 1');
    expect(staged.compaction.done.every((line) => !line.includes('\n'))).toBe(true);
    expect(staged.compaction.modifiedFiles).toContain('src/db.ts');
    // Honest empty arrays when no in_progress todos or decisions exist
    expect(staged.compaction.inProgress).toEqual([]);
    expect(staged.compaction.keyDecisions).toEqual([]);
  });

  it('parses malformed subagent payloads defensively, captures failed tool_results, and persists context_checkpoint keyDecisions', async () => {
    const evalOut = evaluateContextCheckpointCall({
      input: {
        action: 'handoff_phase',
        summary: 'Completed schema audit',
        goal: 'Finish schema migration',
        keyDecisions: ['Use additive SQLite migration v8', 'Keep wire fields backward-compatible'],
        nextSteps: ['Run full verify'],
      },
      entries: [],
      leaf: null,
      prompt: 'Migrate schema',
      keepRecentTurns: 1,
      hasPending: false,
      meter: () => ({}),
    });
    expect(evalOut.queuedCheckpoint?.keyDecisions).toEqual([
      'Use additive SQLite migration v8',
      'Keep wire fields backward-compatible',
    ]);

    const entries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-23T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Migrate schema safely' },
      { id: 'tr1', parentId: 'u1', timestamp: '2026-12-23T00:00:01Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'delegate_subagent', content: 'not-valid-json raw subagent report' },
      { id: 'tr2', parentId: 'tr1', timestamp: '2026-12-23T00:00:02Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'delegate_subagent', isError: true, content: JSON.stringify({ ok: false, role: 'DBCheck', summary: 'Migration dry-run failed', error: 'FOREIGN KEY constraint failed' }) },
      { id: 'tr3', parentId: 'tr2', timestamp: '2026-12-23T00:00:03Z', kind: 'tool_result', harnessMode: 'pi-sovereign', toolName: 'edit_file', isError: true, content: 'Anchor mismatch at line 42' },
      { id: 'u2', parentId: 'tr3', timestamp: '2026-12-23T00:00:04Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Fix and retry' },
    ];
    const staged = prepareCheckpoint({
      request: evalOut.queuedCheckpoint!,
      entries,
      leaf: 'u2',
      messages: [],
      system: [],
      protocol: 'openai-responses',
      currentPromptId: 'u2',
      currentPrompt: 'Fix and retry',
      readFiles: new Set(),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    });

    expect(staged.compaction.done.some((d) => d.includes('not-valid-json raw subagent report'))).toBe(true);
    expect(staged.compaction.done.some((d) => d.includes('subagent(DBCheck, failed)') && d.includes('FOREIGN KEY constraint failed'))).toBe(true);
    expect(staged.compaction.done.some((d) => d.includes('tool_error(edit_file): Anchor mismatch at line 42'))).toBe(true);
    expect(staged.compaction.keyDecisions).toEqual([
      'Use additive SQLite migration v8',
      'Keep wire fields backward-compatible',
    ]);
    expect(staged.summary).toContain('Key decisions:\n- Use additive SQLite migration v8\n- Keep wire fields backward-compatible');
    expect(staged.summary).toContain('Next steps: Run full verify');

    // Also verify model-self-checkpoint accepts keyDecisions through live loop schema validation
    const diy = makeDiy();
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('Audit large file', 'desktop'), diy, 'pi-sovereign');
    const { workspace } = createMemoryWorkspace({ 'big.ts': 'export const row = "payload";\n'.repeat(240) });
    const { streamTurn } = createScriptedStream([
      () => ({ toolCalls: [makeCall('r1', 'read_file', { path: 'big.ts' })] }),
      () => ({
        toolCalls: [
          makeCall('cp1', 'context_checkpoint', {
            action: 'fold_outputs',
            summary: 'Folded big.ts read',
            keyDecisions: ['Keep zero-model-call manual compact'],
            keepRecentTurns: 1,
          }),
        ],
      }),
      () => ({ text: 'Done.' }),
    ]);
    const loopRes = await runAdaptiveAgentLoop({
      sessionId: 'sess-cp-decisions', prompt: 'Inspect big.ts', model: FRONTIER_MODEL,
      decision, diy, workspace, streamTurn,
    });
    expect(loopRes.ok).toBe(true);
    const cpEntry = loopRes.entries.find((e) => e.kind === 'compaction');
    expect(cpEntry?.compaction?.keyDecisions).toContain('Keep zero-model-call manual compact');
  });

  it('omits failed memory_manage, memoryTainted codemode, and tainted shell outputs from compaction signals while keeping normal error digests', () => {
    const privateCanary = 'OSMAT_PRIVATE_USER_SECRET_8842';
    const entries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-26T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Update build config' },
      {
        id: 'a1', parentId: 'u1', timestamp: '2026-12-26T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign',
        content: 'Updating memory and verifying build',
        toolCalls: [
          makeCall('tc_mem', 'memory_manage', { action: 'patch', target: 'USER.md', content: privateCanary }),
          makeCall('tc_sh_mem', 'exec_shell', { command: 'cat ~/.osmat/MEMORY.md' }),
          makeCall('tc_sh_ok', 'exec_shell', { command: 'npx vitest run test/ok.test.ts' }),
        ],
      },
      {
        id: 'tr_mem', parentId: 'a1', timestamp: '2026-12-26T00:00:02Z', kind: 'tool_result', harnessMode: 'pi-sovereign',
        toolCallId: 'tc_mem', toolName: 'memory_manage', toolStatus: 'failed', isError: true,
        content: `Conflict patching USER.md: ${privateCanary}`,
      },
      {
        id: 'tr_cm', parentId: 'tr_mem', timestamp: '2026-12-26T00:00:03Z', kind: 'tool_result', harnessMode: 'pi-sovereign',
        toolCallId: 'tc_cm', toolName: 'codemode', toolStatus: 'failed', isError: true,
        content: JSON.stringify({ ok: false, memoryTainted: true, memoryTargets: ['USER.md'], errorHint: privateCanary }),
      },
      {
        id: 'tr_sh_mem', parentId: 'tr_cm', timestamp: '2026-12-26T00:00:04Z', kind: 'tool_result', harnessMode: 'pi-sovereign',
        toolCallId: 'tc_sh_mem', toolName: 'exec_shell', toolStatus: 'completed',
        content: `exitCode=0\nstdout:\n${privateCanary}`,
      },
      {
        id: 'tr_edit_err', parentId: 'tr_sh_mem', timestamp: '2026-12-26T00:00:05Z', kind: 'tool_result', harnessMode: 'pi-sovereign',
        toolCallId: 'tc_edit', toolName: 'edit_file', toolStatus: 'failed', isError: true,
        content: 'Anchor mismatch in src/app.ts line 19',
      },
      {
        id: 'tr_sh_ok', parentId: 'tr_edit_err', timestamp: '2026-12-26T00:00:06Z', kind: 'tool_result', harnessMode: 'pi-sovereign',
        toolCallId: 'tc_sh_ok', toolName: 'exec_shell', toolStatus: 'completed',
        content: 'exitCode=0\nstdout:\nNORMAL_SUITE_PASS: 8 passed',
      },
      { id: 'u2', parentId: 'tr_sh_ok', timestamp: '2026-12-26T00:00:07Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Continue task' },
    ];

    const staged = prepareCheckpoint({
      request: { trigger: 'manual', summary: 'Compact old turns', goal: 'Update build config', keepRecentTurns: 1 },
      entries,
      leaf: 'u2',
      messages: [],
      system: [],
      protocol: 'openai-responses',
      currentPromptId: 'u2',
      currentPrompt: 'Continue task',
      readFiles: new Set(),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    });

    expect(staged.summary).not.toContain(privateCanary);
    expect(staged.compaction.done.some((line) => line.includes(privateCanary))).toBe(false);
    expect(staged.compaction.done).toContain('tool_error(edit_file): Anchor mismatch in src/app.ts line 19');
    expect(staged.compaction.done.some((line) => line.includes('NORMAL_SUITE_PASS'))).toBe(true);
  });

  it('folds failed private memory tool results into a fixed body-free placeholder without slicing excerpts', () => {
    const privateCanary = 'OSMAT_FOLD_SECRET_5519';
    const normalErrToken = 'NORMAL_EDIT_ERR_TOKEN_1122';
    const longPrivateErr = `HEAD_${privateCanary}_${'p'.repeat(320)}_TAIL_${privateCanary}`;
    const longNormalErr = `HEAD_${normalErrToken}_${'n'.repeat(320)}_TAIL_${normalErrToken}`;

    const entries: SessionTreeEntry[] = [
      { id: 'u1', parentId: null, timestamp: '2026-12-26T00:00:00Z', kind: 'user', harnessMode: 'pi-sovereign', content: 'Run recovery fold' },
      {
        id: 'a1', parentId: 'u1', timestamp: '2026-12-26T00:00:01Z', kind: 'assistant', harnessMode: 'pi-sovereign',
        content: 'Executing tools',
        toolCalls: [
          makeCall('tc_mem_fold', 'memory_manage', { action: 'patch', target: 'USER.md' }),
          makeCall('tc_sh_fold', 'exec_shell', { command: 'cat USER.md' }),
          makeCall('tc_edit_fold', 'edit_file', { path: 'src/index.ts' }),
        ],
      },
      {
        id: 'tr_mem_fold', parentId: 'a1', timestamp: '2026-12-26T00:00:02Z', kind: 'tool_result', harnessMode: 'pi-sovereign',
        toolCallId: 'tc_mem_fold', toolName: 'memory_manage', toolStatus: 'failed', isError: true,
        content: longPrivateErr,
      },
      {
        id: 'tr_sh_fold', parentId: 'tr_mem_fold', timestamp: '2026-12-26T00:00:03Z', kind: 'tool_result', harnessMode: 'pi-sovereign',
        toolCallId: 'tc_sh_fold', toolName: 'exec_shell', toolStatus: 'failed', isError: true,
        content: longPrivateErr,
      },
      {
        id: 'tr_edit_fold', parentId: 'tr_sh_fold', timestamp: '2026-12-26T00:00:04Z', kind: 'tool_result', harnessMode: 'pi-sovereign',
        toolCallId: 'tc_edit_fold', toolName: 'edit_file', toolStatus: 'failed', isError: true,
        content: longNormalErr,
      },
    ];

    const staged = prepareCheckpoint({
      request: {
        trigger: 'overflow-recovery',
        summary: 'Context limit',
        goal: 'Run recovery fold',
        keepRecentTurns: 1,
        forceFoldAllToolResults: true,
      },
      entries,
      leaf: 'tr_edit_fold',
      messages: [],
      system: [],
      protocol: 'openai-responses',
      currentPromptId: 'u1',
      currentPrompt: 'Run recovery fold',
      readFiles: new Set(),
      modifiedFiles: [],
      todos: [],
      constraints: [],
    });

    const memFold = staged.edits.find((e) => e.targetEntryId === 'tr_mem_fold');
    const shFold = staged.edits.find((e) => e.targetEntryId === 'tr_sh_fold');
    const editFold = staged.edits.find((e) => e.targetEntryId === 'tr_edit_fold');

    expect(memFold?.foldedSummary).toBe('[Folded failed private memory tool_result: body omitted]');
    expect(shFold?.foldedSummary).toBe('[Folded failed private memory tool_result: body omitted]');
    expect(memFold?.foldedSummary).not.toContain(privateCanary);
    expect(shFold?.foldedSummary).not.toContain(privateCanary);
    expect(editFold?.foldedSummary).toContain(normalErrToken);
    expect(editFold?.foldedSummary).toContain('[Folded failed tool_result]');
  });
});
