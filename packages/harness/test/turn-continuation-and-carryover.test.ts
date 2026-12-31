import { describe, expect, it } from 'vitest';
import type { ModelDescriptor, OsmatDiyProfile, SessionTreeEntry, WireStreamFn, WireTurnRequest, WireTurnResult, WorkspaceOperations } from '@osmat/protocol';
import { analyzeTaskPrompt, routeTaskAndModel, runAdaptiveAgentLoop, seedPriorMessages } from '../src/index.js';
import { evaluateContextCheckpointCall, prepareCheckpoint } from '../src/agent-context.js';
import { collectCompactionCarryover, extractIdentifiers, extractUserRules } from '../src/compaction-carryover.js';
import { announcesNextStep, describeMissingReport, resolveSubagentReport } from '../src/turn-continuation.js';

const MODEL: ModelDescriptor = {
  id: 'anthropic/claude-opus-4-6', displayName: 'Claude Opus 4.6', provider: 'anthropic', tier: 'frontier', tierScore: 98,
  tierReasons: ['frontier'], contextWindow: 200_000, maxOutputTokens: 16_384, reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'], preferredWireApi: 'anthropic-messages',
  modalities: { input: ['text'], output: ['text'] },
};
const workspace: WorkspaceOperations = {
  rootDir: '/mem',
  async listFiles() { return []; },
  async readFile(req) { return { ok: true, path: req.path, content: 'body', totalLines: 1, truncated: false }; },
  async writeFile(req) { return { ok: true, path: req.path, bytesWritten: req.content.length }; },
  async editFile() { return { ok: false, path: '', replacements: 0, error: 'unused' }; },
  async deleteFile(path) { return { ok: true, path }; },
  async execShell() { return { ok: true, exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }; },
};

const diy: OsmatDiyProfile = {
  profileName: 'Test', selfHostedSiteUrl: 'https://osmat.example.test', defaultExecutionPlane: 'hybrid-auto', defaultHarnessMode: 'auto',
  liveApiEndpoint: 'https://api.example.test', liveApiKey: 'test-key', compactionThresholdPct: 0, enableModelSelfCompaction: true,
  enableHashlineOnWeakModels: true, customSystemPreamble: '', tierOverrides: {}, forcedGuards: [], enabledPlugins: [],
};

function run(
  steps: Array<Partial<WireTurnResult>>,
  extra: { mode?: 'pi-sovereign' | 'omo-guarded'; maxTurns?: number; prompt?: string; priorEntries?: SessionTreeEntry[]; subagentDepth?: number } = {},
) {
  const requests: WireTurnRequest[] = [];
  const streamTurn: WireStreamFn = async (req) => {
    requests.push(req);
    const step = steps[requests.length - 1];
    if (!step) throw new Error(`Unexpected wire turn #${requests.length}`);
    if (step.text) req.onEvent?.({ type: 'text_delta', delta: step.text });
    return {
      ok: true, protocolUsed: 'anthropic-messages', stopReason: step.toolCalls?.length ? 'tool_use' : 'end_turn', text: '', thinking: '',
      toolCalls: [], resolvedModel: MODEL.id, resolvedProvider: MODEL.provider, ttftMs: 1,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, ...step,
    };
  };
  const { mode = 'pi-sovereign', prompt = 'do it', ...rest } = extra;
  const decision = routeTaskAndModel(MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy, mode);
  const result = runAdaptiveAgentLoop({ sessionId: 's', prompt, model: MODEL, decision, diy, workspace, streamTurn, ...rest });
  return { result, requests };
}

const call = (id: string, name: string, input: Record<string, unknown>) => ({ id, name, input, inputJson: JSON.stringify(input) });
const cut = (text: string): Partial<WireTurnResult> => ({ ok: false, stopReason: 'error', text, errorMessage: 'Unexpected EOF: cut', streamInterrupted: true });

describe('stream interruption resume', () => {
  it('keeps partial text, drops unexecuted tool calls and continues in the default mode', async () => {
    const { result, requests } = run([
      { ...cut('part one'), toolCalls: [call('w', 'write_file', { path: 'a.txt', content: 'x' })] },
      { text: 'part two' },
    ]);
    const res = await result;
    expect(res.ok).toBe(true);
    expect(res.guardsTriggered).toContain('stream-interruption-resume');
    expect(res.workspaceFilesModified).toEqual([]);
    expect(requests[1]!.messages.slice(-2).map((m) => m.role)).toEqual(['assistant', 'user']);
    expect(requests[1]!.messages.at(-2)).toEqual({ role: 'assistant', content: 'part one' });
    expect(seedPriorMessages(res.entries).some((m) => m.role === 'assistant' && m.content === 'part one')).toBe(true);
  });

  it('stops after two consecutive resumes and says why', async () => {
    const { result, requests } = run([cut('a'), cut('b'), cut('c')]);
    const res = await result;
    expect(requests).toHaveLength(3);
    expect(res.ok).toBe(false);
    expect(res.errorMessage).toContain('interrupted 3 times in a row');
    expect(res.entries.filter((e) => e.title?.endsWith('(interrupted)')).map((e) => e.content)).toEqual(['a', 'b', 'c']);
  });

  it('starts a new budget after a successful turn', async () => {
    const read = { toolCalls: [call('r', 'read_file', { path: 'a.txt' })] };
    const { result } = run([cut('a'), cut('b'), read, cut('c'), { text: 'done' }]);
    expect((await result).ok).toBe(true);
  });

  it('does not resume provider errors', async () => {
    const { result, requests } = run([{ ok: false, errorMessage: 'HTTP 401' }]);
    expect((await result).errorMessage).toBe('HTTP 401');
    expect(requests).toHaveLength(1);
  });
});

describe('announced next step', () => {
  it.each(['好的，我来看一下。', '我会检查日志。', '我先用 git status 检查工作区', '我会把测试跑一遍。', '我来把接口改好。', '我先跑一遍测试。', '我现在去修复。', '我来把测试跑一遍。', '让我先查一下日志', '接下来处理接口', '正在运行测试', '马上开始处理', '我现在开始。', '问题找到了，我来修复：', 'Let me check the logs:', '接下来我会运行测试：', '```js\nconst fence = "```";\n```\n我来修复。', 'Found it. Let me check the logs.', "OK, I'll now fix the parser"])('detects %s', (text) => {
    expect(announcesNextStep(text)).toBe(true);
  });
  it.each(['已完成，测试通过。', '我现在不能执行这个命令。', '我先总结一下。', '我来举个例子。', '我现在看不到日志。', '我先不修改代码。', '我会不再检查日志。', '我来解释原因。', '我会改用中文回答。', '我先用一个例子说明。', '我先用一个运行测试的例子说明。', '我把运行测试的结果整理如下。', '如果需要，我来改', '要我先看一下吗？', 'Let me know if you need more.', 'If you want, I will update the docs.',
    'If you want me to inspect the repository, let me know:', '结果如下：', '完成后我会通知你。', 'if condition:', '写法如下：\n```python\nif condition:\n```', '```\nlet me check\n```', '我来写一个示例：\n```js\nrun();\n```', ''])('ignores %s', (text) => {
    expect(announcesNextStep(text)).toBe(false);
  });
  it('nudges at most twice in omo-guarded and never in the default mode', async () => {
    const say = { text: '好的，我来看一下。' };
    const guarded = run([say, say, say], { mode: 'omo-guarded' });
    expect((await guarded.result).guardsTriggered).toContain('announced-step-continuation');
    expect(guarded.requests).toHaveLength(3);
    const plain = run([say]);
    await plain.result;
    expect(plain.requests).toHaveLength(1);
  });
});

describe('delegated report', () => {
  it('reserves the last delegated turn for the report', async () => {
    const read = (id: string) => ({ toolCalls: [call(id, 'read_file', { path: `${id}.txt` })] });
    const { result, requests } = run([read('a'), read('b'), { text: 'report' }], { subagentDepth: 1, maxTurns: 3 });
    expect((await result).ok).toBe(true);
    expect(requests[1]!.messages.at(-1)!.content).not.toContain('final-report-turn');
    expect(requests[2]!.messages.at(-1)!.content).toContain('final-report-turn');
  });
  it('does not pass off a progress update as the report', async () => {
    const busy = (id: string) => ({ text: `Reading ${id}`, toolCalls: [call(id, 'read_file', { path: `${id}.txt` })] });
    const exhausted = await run([busy('a'), busy('b')], { subagentDepth: 1, maxTurns: 2 }).result;
    const report = resolveSubagentReport(exhausted, 'Reading b');
    expect(report).toMatch(/^INCOMPLETE/);
    expect(report).toContain('read_file x2');
    expect(report).toContain('Last progress update: Reading b');
    const finished = await run([{ text: 'final' }], { subagentDepth: 1 }).result;
    expect(resolveSubagentReport(finished, 'final')).toBe('final');
  });
  it('marks the report incomplete when a delegated tool call is followed by a thinking-only turn', async () => {
    const { result } = run([
      { toolCalls: [call('review', 'delegate_subagent', { role: 'Reviewer', task: 'Read the logs' })] },
      { text: 'Reading logs', toolCalls: [call('read', 'read_file', { path: 'app.log' })] },
      { text: '', thinking: 'Working', stopReason: 'length' },
      { text: 'Done' },
    ]);
    const receipt = (await result).entries.find((entry) => entry.kind === 'tool_result' && entry.toolCallId === 'review');
    const { report } = JSON.parse(receipt!.content!);
    expect(report).toMatch(/^INCOMPLETE:/);
    expect(report).toContain('Tool calls: read_file');
    expect(report).toContain('Last progress update: Reading logs');
  });
  it('preserves the last reply while waiting for approval', () => {
    const pausedForApproval = { toolCallId: 'a', code: 'approval', reason: 'Confirm' };
    expect(resolveSubagentReport({ entries: [], turnsExecuted: 1, pausedForApproval }, 'Waiting')).toBe('Waiting');
  });
  it('describes a missing report', () => {
    const base = { parentId: null, timestamp: '', harnessMode: 'pi-sovereign' as const, kind: 'tool_call' as const, toolName: 'read_file' };
    expect(describeMissingReport([{ ...base, id: '1' }, { ...base, id: '2' }], 4)).toContain('read_file x2');
  });
});

describe('compaction carryover', () => {
  it('extracts standing rules without questions, quotes or code', () => {
    expect(extractUserRules('帮我审一下 PR\n不允许合并只允许留comment\n能不能快一点？\n> 不要引用\n```\n// never run\n```\n- Always run the tests.'))
      .toEqual(['不允许合并只允许留comment', 'Always run the tests.']);
    expect(extractUserRules('看看别人的实现，区别在哪里')).toEqual([]);
  });
  it('extracts identifiers and ignores plain words', () => {
    expect(extractIdentifiers('See https://ci.example.test/run/42. On `devin/123-fix` at `3e3cc271`, `true` and `npm run verify`'))
      .toEqual(['https://ci.example.test/run/42', 'devin/123-fix', '3e3cc271']);
  });
  it('bounds both lists and keeps the latest mention', () => {
    const entry: SessionTreeEntry = {
      id: 'u', parentId: null, timestamp: '', kind: 'user', harnessMode: 'pi-sovereign',
      content: Array.from({ length: 40 }, (_, i) => `不要改 \`src/file-${i}.ts\``).join('\n'),
    };
    const out = collectCompactionCarryover({ oldEntries: [entry], prior: { userRules: ['必须跑测试'], identifiers: ['a/b'] }, knownFiles: [] });
    expect(out.userRules).toHaveLength(12);
    expect(out.userRules.at(-1)).toContain('file-39');
    expect(out.identifiers.length).toBeLessThanOrEqual(16);
  });
  it('keeps mentioned paths that the read-file list has no room for', () => {
    const base = { timestamp: '', harnessMode: 'pi-sovereign' as const };
    const pad = 'context '.repeat(60);
    const entries: SessionTreeEntry[] = [
      { ...base, id: 'u1', parentId: null, kind: 'user', content: `Start ${pad}` },
      { ...base, id: 'a1', parentId: 'u1', kind: 'assistant', content: `Compared \`src/f0.ts\` with \`src/f15.ts\` ${pad}` },
      { ...base, id: 'u2', parentId: 'a1', kind: 'user', content: 'Next' },
      { ...base, id: 'a2', parentId: 'u2', kind: 'assistant', content: 'Ok' },
    ];
    const staged = prepareCheckpoint({
      request: { trigger: 'manual', summary: '', goal: 'g', keepRecentTurns: 1 }, entries, leaf: 'a2', messages: seedPriorMessages(entries),
      system: [], protocol: 'anthropic-messages', currentPromptId: 'u2', currentPrompt: 'Next',
      readFiles: new Set(Array.from({ length: 16 }, (_, i) => `src/f${i}.ts`)), modifiedFiles: [], todos: [], constraints: [],
    });
    expect(staged.compaction.identifiers).toEqual(['src/f15.ts']);
    expect(staged.summary).toContain('src/f15.ts');
  });
  it('carries an early rule and identifier through repeated compactions and a cold reload', async () => {
    const pad = 'verbose audit trace context '.repeat(40);
    let seq = 0;
    let entries: SessionTreeEntry[] = [];
    const say = (kind: 'user' | 'assistant', content: string) => {
      const id = `e${++seq}`;
      entries.push({ id, parentId: entries.at(-1)?.id ?? null, timestamp: '2026-12-25T00:00:00Z', kind, harnessMode: 'pi-sovereign', content });
    };
    say('user', `Review the open changes ${pad}\n不允许合并只允许留comment`);
    say('assistant', `Working on \`devin/123-fix\` ${pad}`);
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < 8; i += 1) {
        say('user', `Next item ${round}-${i} ${pad}`);
        say('assistant', `Handled ${round}-${i} ${pad}`);
      }
      const res = await run([], { prompt: '/compact', priorEntries: entries }).result;
      expect(res.compactionsTriggered).toBe(1);
      entries = [...res.entries];
    }
    const summary = seedPriorMessages(entries)[0]!.content;
    expect(summary).toContain('不允许合并只允许留comment');
    expect(summary).toContain('devin/123-fix');
  });

  it('resolves aged folded tool outputs from raw branch while keeping kept entries folded', () => {
    const base = { timestamp: '2026-12-25T00:00:00Z', harnessMode: 'pi-sovereign' as const };
    const pad = 'verbose trace detail '.repeat(35);
    const subagentJson = JSON.stringify({
      ok: true,
      role: 'SecurityAuditor',
      report: `Audited token verifier and closed replay window ${pad}`,
      filesModified: ['packages/harness/src/token-guard.ts'],
      verification: 'vitest token-guard 12/12 passed',
    });
    const shellOutput = `exitCode=0\nstdout:\nPASS packages/harness/test/token-guard.test.ts ${pad}`;
    const entries: SessionTreeEntry[] = [
      { ...base, id: 'u1', parentId: null, kind: 'user', content: 'Harden token verifier and verify tests' },
      { ...base, id: 'a1', parentId: 'u1', kind: 'assistant', content: `Delegating audit ${pad}`, toolCalls: [call('tc_sub', 'delegate_subagent', { role: 'SecurityAuditor' }), call('tc_sh', 'exec_shell', { command: 'npx vitest run token-guard' })] },
      { ...base, id: 'tr_sub', parentId: 'a1', kind: 'tool_result', toolCallId: 'tc_sub', toolName: 'delegate_subagent', content: subagentJson },
      { ...base, id: 'tr_sh', parentId: 'tr_sub', kind: 'tool_result', toolCallId: 'tc_sh', toolName: 'exec_shell', content: shellOutput },
      { ...base, id: 'ce_sub', parentId: 'tr_sh', kind: 'context_edit', contextEdit: { targetEntryId: 'tr_sub', action: 'fold', foldedSummary: '[Folded by context_checkpoint: folded subagent]', savedTokens: 240 } },
      { ...base, id: 'ce_sh', parentId: 'ce_sub', kind: 'context_edit', contextEdit: { targetEntryId: 'tr_sh', action: 'fold', foldedSummary: '[Folded by context_checkpoint: folded shell]', savedTokens: 220 } },
      { ...base, id: 'u2', parentId: 'ce_sh', kind: 'user', content: 'Check the recent log too' },
      { ...base, id: 'a2', parentId: 'u2', kind: 'assistant', content: 'Reading recent log.', toolCalls: [call('tc_kept', 'read_file', { path: 'recent.log' })] },
      { ...base, id: 'tr_kept', parentId: 'a2', kind: 'tool_result', toolCallId: 'tc_kept', toolName: 'read_file', content: `RAW_KEPT_LOG ${pad}` },
      { ...base, id: 'ce_kept', parentId: 'tr_kept', kind: 'context_edit', contextEdit: { targetEntryId: 'tr_kept', action: 'fold', foldedSummary: '[Folded by context_checkpoint: folded recent log]', savedTokens: 200 } },
    ];
    const staged = prepareCheckpoint({
      request: { trigger: 'manual', summary: '', goal: '', keepRecentTurns: 1 },
      entries, leaf: 'ce_kept', messages: seedPriorMessages(entries, 'ce_kept'),
      system: [], protocol: 'anthropic-messages', currentPromptId: 'u2', currentPrompt: 'Check the recent log too',
      readFiles: new Set(['recent.log']), modifiedFiles: [], todos: [], constraints: [],
    });
    expect(staged.compaction.done.some((line) => line.includes('subagent(SecurityAuditor, ok)') && line.includes('Audited token verifier'))).toBe(true);
    expect(staged.compaction.modifiedFiles).toContain('packages/harness/src/token-guard.ts');
    expect(staged.compaction.done.some((line) => line.includes('verify(exec_shell, pass)') && line.includes('PASS packages/harness/test/token-guard.test.ts'))).toBe(true);
    expect(staged.summary).toContain('SecurityAuditor');
    expect(staged.summary).toContain('PASS packages/harness/test/token-guard.test.ts');
    const keptToolMsg = staged.projected.find((m) => m.role === 'tool_result' && m.toolCallId === 'tc_kept');
    expect(keptToolMsg?.content).toBe('[Folded by context_checkpoint: folded recent log]');
  });

  it('preserves primaryGoal when handoff_phase omits goal on a short continuation prompt', () => {
    const base = { timestamp: '2026-12-25T00:00:00Z', harnessMode: 'pi-sovereign' as const };
    const entries: SessionTreeEntry[] = [
      { ...base, id: 'u1', parentId: null, kind: 'user', content: 'Refactor compaction carryover without changing protocol schemas' },
      { ...base, id: 'a1', parentId: 'u1', kind: 'assistant', content: 'Phase 1 analysis complete.' },
      { ...base, id: 'u2', parentId: 'a1', kind: 'user', content: '继续' },
      { ...base, id: 'a2', parentId: 'u2', kind: 'assistant', content: 'Preparing phase handoff.' },
    ];
    const omitted = evaluateContextCheckpointCall({
      input: { action: 'handoff_phase', summary: 'Phase 1 done' },
      entries, leaf: 'a2', prompt: '继续', keepRecentTurns: 1, hasPending: false, meter: () => ({}),
    });
    expect(omitted.queuedCheckpoint?.goal).toBe('');
    const stagedOmitted = prepareCheckpoint({
      request: omitted.queuedCheckpoint!, entries, leaf: 'a2', messages: seedPriorMessages(entries, 'a2'),
      system: [], protocol: 'anthropic-messages', currentPromptId: 'u2', currentPrompt: '继续',
      readFiles: new Set(), modifiedFiles: [], todos: [], constraints: [],
    });
    expect(stagedOmitted.compaction.goal).toBe('Refactor compaction carryover without changing protocol schemas');
    expect(stagedOmitted.summary).toContain('Goal: Refactor compaction carryover without changing protocol schemas');

    const explicit = evaluateContextCheckpointCall({
      input: { action: 'handoff_phase', summary: 'Phase 2', goal: '  Verify rollout readiness  ' },
      entries, leaf: 'a2', prompt: '继续', keepRecentTurns: 1, hasPending: false, meter: () => ({}),
    });
    expect(explicit.queuedCheckpoint?.goal).toBe('Verify rollout readiness');
    const stagedExplicit = prepareCheckpoint({
      request: explicit.queuedCheckpoint!, entries, leaf: 'a2', messages: seedPriorMessages(entries, 'a2'),
      system: [], protocol: 'anthropic-messages', currentPromptId: 'u2', currentPrompt: '继续',
      readFiles: new Set(), modifiedFiles: [], todos: [], constraints: [],
    });
    expect(stagedExplicit.compaction.goal).toBe('Verify rollout readiness');
  });

  it('retains standing EN and ZH rules on short lines ending with a question', () => {
    expect(extractUserRules('Never force-push to main. Can you check the diff?')).toEqual(['Never force-push to main.']);
    expect(extractUserRules('不允许合并 PR，你能先看看日志吗？')).toEqual(['不允许合并 PR']);
    expect(extractUserRules("Don't touch vendor/agenthub, can you check the tests?")).toEqual(["Don't touch vendor/agenthub"]);
    expect(extractUserRules('Do not touch vendor/agenthub, can you check the tests?')).toEqual(['Do not touch vendor/agenthub']);
    expect(extractUserRules('不允许合并，只允许留 comment')).toEqual(['不允许合并，只允许留 comment']);
    expect(extractUserRules('先看一下日志，能不能快一点？')).toEqual([]);
    expect(extractUserRules('这个配置必须手动填写，还是可以自动生成？')).toEqual([]);
    expect(extractUserRules('Do we always use the cached value, or can a newer value be used?')).toEqual([]);
    expect(extractUserRules('We must always use the cached value, or can a newer value be used?')).toEqual([]);
    expect(extractUserRules('这个配置必须手动填写，对吗？')).toEqual([]);
    expect(extractUserRules('We must always use the cached value, right?')).toEqual([]);
    expect(extractUserRules('Should we never force-push, even on feature branches?')).toEqual([]);
    expect(extractUserRules('Never change generated files; except when regeneration is explicitly requested.')).toEqual([
      'Never change generated files; except when regeneration is explicitly requested.',
    ]);
    expect(extractUserRules('不允许改自动生成的文件；除非明确要求重新生成。')).toEqual([
      '不允许改自动生成的文件；除非明确要求重新生成。',
    ]);

    const base = { timestamp: '2026-12-25T00:00:00Z', harnessMode: 'pi-sovereign' as const };
    const entries: SessionTreeEntry[] = [
      {
        ...base,
        id: 'u1',
        parentId: null,
        kind: 'user',
        content: [
          'Never force-push to main. Can you check the diff?',
          '不允许合并 PR，你能先看看日志吗？',
          '这个配置必须手动填写，还是可以自动生成？',
          'Do we always use the cached value, or can a newer value be used?',
          'Never change generated files; except when regeneration is explicitly requested.',
          '不允许改自动生成的文件；除非明确要求重新生成。',
        ].join('\n'),
      },
      { ...base, id: 'a1', parentId: 'u1', kind: 'assistant', content: 'Checked.' },
      { ...base, id: 'u2', parentId: 'a1', kind: 'user', content: '继续' },
      { ...base, id: 'a2', parentId: 'u2', kind: 'assistant', content: 'Ok.' },
    ];
    const staged = prepareCheckpoint({
      request: { trigger: 'manual', summary: '', goal: '', keepRecentTurns: 1 },
      entries, leaf: 'a2', messages: seedPriorMessages(entries, 'a2'),
      system: [], protocol: 'anthropic-messages', currentPromptId: 'u2', currentPrompt: '继续',
      readFiles: new Set(), modifiedFiles: [], todos: [], constraints: [],
    });
    expect(staged.compaction.userRules).toEqual([
      'Never force-push to main.',
      '不允许合并 PR',
      'Never change generated files; except when regeneration is explicitly requested.',
      '不允许改自动生成的文件；除非明确要求重新生成。',
    ]);
    expect(staged.summary).toContain('Never force-push to main.');
    expect(staged.summary).toContain('不允许合并 PR');
    expect(staged.summary).toContain('Never change generated files; except when regeneration is explicitly requested.');
    expect(staged.summary).toContain('不允许改自动生成的文件；除非明确要求重新生成。');
  });
});
