import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DagNodeState,
  ModelDescriptor,
  OsmatDiyProfile,
  SessionTreeEntry
} from '@osmat/protocol';
import {
  PI_CORE_TOOLS,
  advanceDagFrontier,
  analyzeTaskPrompt,
  buildHarnessToolSchemas,
  buildInteractiveRunTrace,
  buildPiSystemDelta,
  checkNoSleepPollingCommand,
  computeLineHash2,
  escalateDagNode,
  finalizeDagNodes,
  formatHashlines,
  parseEscalationSignal,
  planFrontierDag,
  projectSessionBranch,
  routeTaskAndModel,
  streamLiveOrSimulatedTurn,
  unskipDownstreamDagNodes,
  verifyAndApplyHashlineEdit,
  verifyClaimReceipt,
  verifyReadBeforeWriteLock
} from '../src/index.js';

const FRONTIER_MODEL: ModelDescriptor = {
  id: 'claude-opus-4.6',
  displayName: 'Claude Opus 4.6',
  provider: 'anthropic',
  tier: 'frontier',
  tierScore: 97,
  tierReasons: ['frontier reasoning', 'strong tool autonomy'],
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  reasoning: true,
  supportedEfforts: ['low', 'medium', 'high'],
  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
  preferredWireApi: 'anthropic-messages'
};

const WEAK_TEXT_ONLY_MODEL: ModelDescriptor = {
  id: 'qwen-coder-flash-7b',
  displayName: 'Qwen Coder Flash 7B',
  provider: 'dashscope',
  tier: 'fast_weak',
  tierScore: 44,
  tierReasons: ['fast edge model', 'needs deterministic guards'],
  contextWindow: 32_768,
  maxOutputTokens: 4_096,
  reasoning: false,
  supportedEfforts: ['none'],
  modalities: { input: ['text'], output: ['text'] },
  preferredWireApi: 'openai-completions'
};

function makeDiy(overrides?: Partial<OsmatDiyProfile>): OsmatDiyProfile {
  return {
    profileName: 'Tanner Hybrid Default',
    selfHostedSiteUrl: 'https://osmat.example.internal',
    defaultExecutionPlane: 'hybrid-auto',
    defaultHarnessMode: 'auto',
    liveApiEndpoint: '',
    liveApiKey: '',
    compactionThresholdPct: 78,
    enableModelSelfCompaction: true,
    enableHashlineOnWeakModels: true,
    customSystemPreamble: '',
    tierOverrides: {},
    forcedGuards: [],
    enabledPlugins: ['magpie', 'agenthub', 'hermes'],
    ...overrides
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('@osmat/harness — analyzeTaskPrompt & routeTaskAndModel', () => {
  it('detects mobile actuation, financial checkout risk, repo/shell intents, and complexity', () => {
    const music = analyzeTaskPrompt('帮我切歌到下一首音乐', 'android');
    expect(music.requiresMobileActuation).toBe(true);
    expect(music.requiresRepoOrShell).toBe(false);
    expect(music.estimatedComplexity).toBe('simple');
    expect(music.sideEffectRisk).toBe('reversible');

    const shopping = analyzeTaskPrompt('在淘宝和京东比价蓝牙耳机，选最低价加购并准备下单付款', 'android');
    expect(shopping.requiresMobileActuation).toBe(true);
    expect(shopping.sideEffectRisk).toBe('critical_financial');
    expect(shopping.estimatedComplexity).toBe('complex');

    const englishPay = analyzeTaskPrompt('Verify payload display layout in README', 'desktop');
    expect(englishPay.sideEffectRisk).not.toBe('critical_financial');

    const englishCheckout = analyzeTaskPrompt('Proceed to checkout and pay for order', 'web');
    expect(englishCheckout.sideEffectRisk).toBe('critical_financial');

    const repoDag = analyzeTaskPrompt('重构多模块架构，设计并行 DAG 调度器并执行 git 编译测试与部署', 'desktop');
    expect(repoDag.requiresRepoOrShell).toBe(true);
    expect(repoDag.estimatedComplexity).toBe('complex');
    expect(repoDag.sideEffectRisk).toBe('high');
  });

  it('leaves planning to the model by default and honors explicit OMO selection', () => {
    const diy = makeDiy();

    const simpleRepo = analyzeTaskPrompt('修复 score.ts 的边界条件并运行测试', 'desktop');
    const piDecision = routeTaskAndModel(FRONTIER_MODEL, simpleRepo, diy);
    expect(piDecision.resolvedMode).toBe('pi-sovereign');
    expect(piDecision.activeTools).toEqual(expect.arrayContaining([...PI_CORE_TOOLS, 'tool_search', 'context_checkpoint']));
    expect(piDecision.deferredTools).toContain('mobile_media_transport');
    expect(piDecision.selfCompactionEnabled).toBe(true);
    expect(piDecision.cacheStrategy).toBe('transcript-incremental-system');

    const automatic = routeTaskAndModel(WEAK_TEXT_ONLY_MODEL, simpleRepo, diy);
    expect(automatic.resolvedMode).toBe('pi-sovereign');
    expect(automatic.enabledGuards).toEqual(['multimodal-context-firewall']);
    const weakDecision = routeTaskAndModel(WEAK_TEXT_ONLY_MODEL, simpleRepo, diy, 'omo-guarded');
    expect(weakDecision.resolvedMode).toBe('omo-guarded');
    expect(weakDecision.hashlineEnabled).toBe(true);
    expect(weakDecision.enabledGuards).toEqual(
      expect.arrayContaining([
        'hashline-anchor-edit',
        'read-before-write-lock',
        'repeat-call-circuit-breaker',
        'no-sleep-polling-guard',
        'boulder-todo-continuation',
        'claim-receipt-verifier',
        'multimodal-context-firewall'
      ])
    );

    const complexArch = analyzeTaskPrompt('重构多模块架构并编排跨包并行 DAG 测试流水线', 'android');
    expect(routeTaskAndModel(FRONTIER_MODEL, complexArch, diy).resolvedMode).toBe('pi-sovereign');
    const dagDecision = routeTaskAndModel(FRONTIER_MODEL, complexArch, diy, 'omo-dag');
    expect(dagDecision.resolvedMode).toBe('omo-dag');
    expect(dagDecision.enabledGuards).toContain('claim-receipt-verifier');
    expect(dagDecision.executionPlane).toBe('workstation-remote');

    const dagNoAgentHub = routeTaskAndModel(
      FRONTIER_MODEL,
      complexArch,
      makeDiy({ enabledPlugins: ['magpie'] })
    );
    expect(dagNoAgentHub.executionPlane).toBe('cloud-hub');

    const mobileOnly = analyzeTaskPrompt('打开学习通后台刷课并开启静音检测', 'android');
    const mobileDecision = routeTaskAndModel(FRONTIER_MODEL, mobileOnly, diy);
    expect(mobileDecision.executionPlane).toBe('phone-direct-api');

    const explicitOnCheckout = analyzeTaskPrompt('立即下单并支付订单', 'android');
    const honored = routeTaskAndModel(FRONTIER_MODEL, explicitOnCheckout, diy, 'pi-sovereign');
    expect(honored.resolvedMode).toBe('pi-sovereign');
    expect(honored.enabledGuards).toContain('financial-checkout-fence');
  });
});

describe('@osmat/harness — Clean-room Hashline, Guards & Claim-Receipt', () => {
  it('computes 2-consonant line hashes, auto-strips weak-model prefix, and previews ±2 mismatch lines', () => {
    const h1 = computeLineHash2('  export const limit = 42;  ');
    const h2 = computeLineHash2('export   const limit = 42;');
    const h3 = computeLineHash2('export const limit = 99;');
    expect(h1).toMatch(/^[BCDFGHJKLMNPQRST]{2}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);

    const sample = [
      'line one',
      'line two',
      'const retries = 1;',
      'line four',
      'line five',
      'line six'
    ].join('\n');
    const formatted = formatHashlines('src/retry.ts', sample);
    expect(formatted.lines).toHaveLength(6);
    const line3Hash = formatted.lines[2]!.hash2;
    expect(formatted.lines[2]!.formatted).toBe(`3#${line3Hash}|const retries = 1;`);

    const echoed = verifyAndApplyHashlineEdit(
      sample,
      3,
      line3Hash,
      `3#${line3Hash}|const retries = 3;`
    );
    expect(echoed.ok).toBe(true);
    expect(echoed.autoCorrected).toBe(true);
    expect(echoed.updatedContent?.split('\n')[2]).toBe('const retries = 3;');

    const wrongHash = line3Hash === 'BC' ? 'DF' : 'BC';
    const mismatch = verifyAndApplyHashlineEdit(sample, 3, wrongHash, 'const retries = 5;');
    expect(mismatch.ok).toBe(false);
    const previewLines = mismatch.mismatchPreview?.split('\n') ?? [];
    expect(previewLines).toHaveLength(5);
    expect(previewLines[0]?.startsWith('1#')).toBe(true);
    expect(previewLines[4]?.startsWith('5#')).toBe(true);

    // Preserves CRLF line endings during hashline edits
    const crlfDoc = 'const a = 1;\r\nconst b = 2;\r\n';
    const crlfPreview = verifyAndApplyHashlineEdit(crlfDoc, 1, 'ZZ', 'const a = 10;');
    expect(crlfPreview.ok).toBe(false);
    const crlfHash = /^1#([A-Z]{2})\|/.exec(crlfPreview.mismatchPreview ?? '')?.[1] ?? '';
    const crlfApplied = verifyAndApplyHashlineEdit(crlfDoc, 1, crlfHash, 'const a = 10;');
    expect(crlfApplied.ok).toBe(true);
    expect(crlfApplied.updatedContent).toBe('const a = 10;\r\nconst b = 2;\r\n');
  });

  it('enforces Claim-Receipt verification (incl. JSON exitCode), read-before-write lock without substring bypass, and no-sleep polling', () => {
    const baseEntries: SessionTreeEntry[] = [
      { id: 'e1', parentId: null, timestamp: '2026-12-04T00:00:00Z', kind: 'tool_call', harnessMode: 'omo-guarded', toolName: 'read', toolInput: { filePath: 'src/app.ts' }, toolStatus: 'completed' },
      { id: 'e2', parentId: 'e1', timestamp: '2026-12-04T00:00:01Z', kind: 'tool_result', harnessMode: 'omo-guarded', toolName: 'edit', toolStatus: 'completed', diffStat: { additions: 2, deletions: 1 } }
    ];

    expect(verifyReadBeforeWriteLock('src/app.ts', baseEntries).allowed).toBe(true);
    expect(verifyReadBeforeWriteLock('src/unseen.ts', baseEntries).allowed).toBe(false);
    const fakeMentionEntries: SessionTreeEntry[] = [
      {
        id: 'm1', parentId: null, timestamp: '2026-12-08T00:00:00Z', harnessMode: 'omo-guarded',
        kind: 'tool_result', title: 'Read README', toolName: 'read_file',
        toolInput: { path: 'README.md' }, toolStatus: 'completed',
        content: '[README.md lines 1-2/2 LF]\nSee src/auth.ts for details.'
      }
    ];
    expect(verifyReadBeforeWriteLock('src/auth.ts', fakeMentionEntries).allowed).toBe(false);
    expect(verifyReadBeforeWriteLock('README.md', fakeMentionEntries).allowed).toBe(true);

    expect(checkNoSleepPollingCommand('sleep 10 && cat build.log').allowed).toBe(false);
    expect(checkNoSleepPollingCommand('sleep "5" && ls').allowed).toBe(false);
    expect(checkNoSleepPollingCommand('while true; do\n  sleep 2\ndone').allowed).toBe(false);
    expect(checkNoSleepPollingCommand('npx vitest run').allowed).toBe(true);

    const premature = verifyClaimReceipt('修复完毕，测试通过！', baseEntries);
    expect(premature.claimDetected).toBe(true);
    expect(premature.verificationRanAfterLastEdit).toBe(false);
    expect(premature.passed).toBe(false);

    const jsonFailVerify = verifyClaimReceipt('测试通过！', [
      { id: 'w1', parentId: null, timestamp: '2026-12-08T00:00:00Z', harnessMode: 'omo-guarded', kind: 'tool_result', title: 'Edit', toolName: 'edit_file', toolStatus: 'completed', diffStat: { additions: 1, deletions: 1 } },
      { id: 'v1', parentId: 'w1', timestamp: '2026-12-08T00:00:01Z', harnessMode: 'omo-guarded', kind: 'tool_call', title: 'Test', toolName: 'termux_exec', toolInput: { command: 'npm test' } },
      { id: 'v2', parentId: 'v1', timestamp: '2026-12-08T00:00:02Z', harnessMode: 'omo-guarded', kind: 'tool_result', title: 'Test', toolName: 'termux_exec', content: '{"ok":false,"exitCode":1}' }
    ]);
    expect(jsonFailVerify.passed).toBe(false);
    expect(jsonFailVerify.lastVerifyExitCode).toBe(1);

    const verifiedEntries: SessionTreeEntry[] = [
      ...baseEntries,
      { id: 'e3', parentId: 'e2', timestamp: '2026-12-04T00:00:02Z', kind: 'tool_call', harnessMode: 'omo-guarded', toolName: 'bash', toolInput: { command: 'npx vitest run' }, toolStatus: 'completed' },
      { id: 'e4', parentId: 'e3', timestamp: '2026-12-04T00:00:03Z', kind: 'tool_result', harnessMode: 'omo-guarded', toolName: 'bash', toolStatus: 'completed', content: 'All suites passed (exitCode=0)' }
    ];
    const verified = verifyClaimReceipt('All tests pass and fix verified.', verifiedEntries);
    expect(verified.passed).toBe(true);
    expect(verified.verificationRanAfterLastEdit).toBe(true);
    expect(verified.lastEditEntryId).toBe('e2');
  });

  it('pairs non-adjacent/interleaved shell receipts, rejects unpaired/running calls, and treats isError as exit 1', () => {
    const editEntry: SessionTreeEntry = {
      id: 'ed1', parentId: null, timestamp: '2026-12-23T00:00:00Z', harnessMode: 'omo-guarded',
      kind: 'tool_result', toolName: 'edit_file', toolStatus: 'completed', diffStat: { additions: 1, deletions: 1 }
    };

    // 1. Interleaved failed verification paired by toolCallId (followed by a passing non-verify shell call)
    const interleavedById = verifyClaimReceipt('修复完毕，测试通过！', [
      editEntry,
      { id: 'c1', parentId: 'ed1', timestamp: '2026-12-23T00:00:01Z', harnessMode: 'omo-guarded', kind: 'tool_call', toolCallId: 'call-test', toolName: 'exec_shell', toolInput: { command: 'npm test' } },
      { id: 'c2', parentId: 'c1', timestamp: '2026-12-23T00:00:02Z', harnessMode: 'omo-guarded', kind: 'tool_call', toolCallId: 'call-status', toolName: 'exec_shell', toolInput: { command: 'git status' } },
      { id: 'r1', parentId: 'c2', timestamp: '2026-12-23T00:00:03Z', harnessMode: 'omo-guarded', kind: 'tool_result', toolCallId: 'call-test', toolName: 'exec_shell', toolStatus: 'failed', content: '1 spec failed' },
      { id: 'r2', parentId: 'r1', timestamp: '2026-12-23T00:00:04Z', harnessMode: 'omo-guarded', kind: 'tool_result', toolCallId: 'call-status', toolName: 'exec_shell', toolStatus: 'completed', content: 'clean' }
    ]);
    expect(interleavedById.passed).toBe(false);
    expect(interleavedById.lastVerifyCommand).toBe('npm test');
    expect(interleavedById.lastVerifyExitCode).toBe(1);

    // 2. Non-adjacent failed verification without toolCallId paired by most recent compatible toolName
    const interleavedNoId = verifyClaimReceipt('全部通过！', [
      editEntry,
      { id: 'c3', parentId: 'ed1', timestamp: '2026-12-23T00:00:01Z', harnessMode: 'omo-guarded', kind: 'tool_call', toolName: 'bash', toolInput: { command: 'npx vitest run' } },
      { id: 'rd', parentId: 'c3', timestamp: '2026-12-23T00:00:02Z', harnessMode: 'omo-guarded', kind: 'tool_result', toolName: 'read_file', toolStatus: 'completed', content: 'file text' },
      { id: 'r3', parentId: 'rd', timestamp: '2026-12-23T00:00:03Z', harnessMode: 'omo-guarded', kind: 'tool_result', toolName: 'bash', toolStatus: 'failed', content: 'AssertionError' }
    ]);
    expect(interleavedNoId.passed).toBe(false);
    expect(interleavedNoId.lastVerifyCommand).toBe('npx vitest run');
    expect(interleavedNoId.lastVerifyExitCode).toBe(1);

    // 3. Unpaired tool_call or running-only tool_result cannot prove verification passed
    const unpaired = verifyClaimReceipt('验证通过！', [
      editEntry,
      { id: 'c4', parentId: 'ed1', timestamp: '2026-12-23T00:00:01Z', harnessMode: 'omo-guarded', kind: 'tool_call', toolCallId: 'call-unpaired', toolName: 'bash', toolInput: { command: 'npm test' }, toolStatus: 'completed' }
    ]);
    expect(unpaired.passed).toBe(false);
    expect(unpaired.verificationRanAfterLastEdit).toBe(false);
    expect(unpaired.lastVerifyCommand).toBeUndefined();

    const runningOnly = verifyClaimReceipt('验证通过！', [
      editEntry,
      { id: 'c5', parentId: 'ed1', timestamp: '2026-12-23T00:00:01Z', harnessMode: 'omo-guarded', kind: 'tool_call', toolCallId: 'call-run', toolName: 'bash', toolInput: { command: 'npm test' } },
      { id: 'r5', parentId: 'c5', timestamp: '2026-12-23T00:00:02Z', harnessMode: 'omo-guarded', kind: 'tool_result', toolCallId: 'call-run', toolName: 'bash', toolStatus: 'running', content: 'running...' }
    ]);
    expect(runningOnly.passed).toBe(false);
    expect(runningOnly.verificationRanAfterLastEdit).toBe(false);
    expect(runningOnly.lastVerifyCommand).toBeUndefined();

    // 4. isError === true infers exit code 1 even without failed toolStatus or exitCode text
    const isErrorOnly = verifyClaimReceipt('All tests pass.', [
      editEntry,
      { id: 'c6', parentId: 'ed1', timestamp: '2026-12-23T00:00:01Z', harnessMode: 'omo-guarded', kind: 'tool_call', toolCallId: 'call-err', toolName: 'exec_shell', toolInput: { command: 'npm run typecheck' } },
      { id: 'r6', parentId: 'c6', timestamp: '2026-12-23T00:00:02Z', harnessMode: 'omo-guarded', kind: 'tool_result', toolCallId: 'call-err', toolName: 'exec_shell', toolStatus: 'completed', isError: true, content: 'TS2322 type mismatch' }
    ]);
    expect(isErrorOnly.passed).toBe(false);
    expect(isErrorOnly.lastVerifyCommand).toBe('npm run typecheck');
    expect(isErrorOnly.lastVerifyExitCode).toBe(1);
  });
});

describe('@osmat/harness — Pi SystemDelta, Session Branch Projection & Frontier DAG', () => {
  it('preserves KV-cache prefix on additive SystemPromptDelta and flags root mutations', () => {
    const additive = buildPiSystemDelta(
      { core_identity: 'Osmat Pi', cwd: '/a' },
      { core_identity: 'Osmat Pi', cwd: '/b', note: 'added' },
      ['read', 'edit'],
      ['edit', 'read', 'tool_search', 'bash']
    );
    expect(additive.cachePrefixPreserved).toBe(true);
    expect(additive.sectionsChanged).toEqual({ cwd: '/b', note: 'added' });
    expect(additive.toolsAdded).toEqual(['bash', 'tool_search']);
    expect(additive.toolsRemoved).toEqual([]);

    const destructive = buildPiSystemDelta(
      { core_identity: 'Osmat Pi' },
      { core_identity: 'Rewritten Root' },
      ['read', 'edit'],
      ['read']
    );
    expect(destructive.cachePrefixPreserved).toBe(false);
    expect(destructive.toolsRemoved).toEqual(['edit']);
  });

  it('projects active session branch across forks, context_edit (fold/omit), and compaction', () => {
    const tree: SessionTreeEntry[] = [
      { id: 'n1', parentId: null, timestamp: 't1', kind: 'user', harnessMode: 'pi-sovereign', content: 'init', tokenEstimate: 500 },
      { id: 'n2-fork', parentId: 'n1', timestamp: 't2', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'abandoned', tokenEstimate: 9000 },
      { id: 'n2', parentId: 'n1', timestamp: 't2', kind: 'tool_result', harnessMode: 'pi-sovereign', content: 'old dump', tokenEstimate: 8000 },
      { id: 'n3', parentId: 'n2', timestamp: 't3', kind: 'tool_result', harnessMode: 'pi-sovereign', content: 'keep fold target', tokenEstimate: 4000 },
      { id: 'n4', parentId: 'n3', timestamp: 't4', kind: 'tool_result', harnessMode: 'pi-sovereign', content: 'omit me', tokenEstimate: 1200 },
      {
        id: 'n5',
        parentId: 'n4',
        timestamp: 't5',
        kind: 'compaction',
        harnessMode: 'pi-sovereign',
        tokenEstimate: 600,
        compaction: {
          trigger: 'model-self-checkpoint',
          goal: 'test',
          constraints: [],
          done: ['n1..n2 compacted'],
          inProgress: [],
          keyDecisions: [],
          nextSteps: [],
          readFiles: [],
          modifiedFiles: [],
          tokensBefore: 13700,
          tokensAfter: 1000,
          firstKeptEntryId: 'n3'
        }
      },
      {
        id: 'n6',
        parentId: 'n5',
        timestamp: 't6',
        kind: 'context_edit',
        harnessMode: 'pi-sovereign',
        contextEdit: { targetEntryId: 'n3', action: 'fold', foldedSummary: '[folded n3]', savedTokens: 3800 }
      },
      {
        id: 'n7',
        parentId: 'n6',
        timestamp: 't7',
        kind: 'context_edit',
        harnessMode: 'pi-sovereign',
        contextEdit: { targetEntryId: 'n4', action: 'omit', savedTokens: 1200 }
      },
      { id: 'n8', parentId: 'n7', timestamp: 't8', kind: 'assistant', harnessMode: 'pi-sovereign', content: 'done', tokenEstimate: 120 }
    ];

    const projected = projectSessionBranch(tree, 'n8');
    expect(projected.compactionApplied).toBe(true);
    const ids = projected.activeEntries.map((e) => e.id);
    expect(ids).toEqual(['n3', 'n5', 'n8']);
    expect(projected.activeEntries[0]?.content).toBe('[folded n3]');
    expect(projected.estimatedTokens).toBe(200 + 600 + 120);
  });

  it('plans Frontier DAG and escalates deep-low to deep-high on architectural boundary', () => {
    const profile = analyzeTaskPrompt('重构多模块架构并编排 DAG 流水线', 'desktop');
    const dag = planFrontierDag(profile, FRONTIER_MODEL);
    expect(dag.filter((n) => n.dependsOn.length === 0).map((n) => n.id)).toEqual(['dag-explore', 'dag-quick']);

    const signal = parseEscalationSignal('Worker blocked -> ESCALATE: deep-high — 跨包状态耦合');
    expect(signal?.targetCategory).toBe('deep-high');

    const escalated = escalateDagNode(dag, 'dag-deep-low', 'deep-high', '跨包状态耦合', FRONTIER_MODEL.id);
    const origin = escalated.find((n) => n.id === 'dag-deep-low');
    expect(origin?.status).toBe('escalated');
    expect(origin?.escalatedTo).toBe('deep-high');
    expect(origin?.residency).toBe('persisted_only');
    expect(escalated.some((n) => n.category === 'deep-high' && n.status === 'running')).toBe(true);
    expect(escalated.filter((n) => n.residency === 'resident').length).toBeLessThanOrEqual(2);
  });

  it('propagates transitive skip in non-topological order before computing maxResident, and supports finalizeDagNodes / unskipDownstreamDagNodes', () => {
    const base = (id: string, dependsOn: string[], status: DagNodeState['status'], residency: DagNodeState['residency']): DagNodeState => ({
      id,
      title: id,
      category: 'quick',
      assignedModel: FRONTIER_MODEL.id,
      dependsOn,
      status,
      residency,
    });

    // Reverse topological order: d -> c -> b -> a (failed), plus independent ready branches r1, r2, r3
    const nonTopo: DagNodeState[] = [
      base('d', ['c'], 'pending', 'queued'),
      base('c', ['b'], 'ready', 'resident'),
      base('b', ['a'], 'pending', 'queued'),
      base('a', [], 'failed', 'resident'),
      base('r1', [], 'pending', 'queued'),
      base('r2', [], 'pending', 'queued'),
      base('r3', [], 'pending', 'queued'),
    ];

    const advanced = advanceDagFrontier(nonTopo, 2);
    const byId = new Map(advanced.map((n) => [n.id, n]));
    expect(byId.get('a')?.residency).toBe('persisted_only');
    expect(byId.get('b')).toMatchObject({ status: 'skipped', residency: 'persisted_only' });
    expect(byId.get('c')).toMatchObject({ status: 'skipped', residency: 'persisted_only' });
    expect(byId.get('d')).toMatchObject({ status: 'skipped', residency: 'persisted_only' });
    // Skipped nodes do not consume maxResident slots; exactly 2 independent ready nodes become resident
    expect(byId.get('r1')).toMatchObject({ status: 'ready', residency: 'resident' });
    expect(byId.get('r2')).toMatchObject({ status: 'ready', residency: 'resident' });
    expect(byId.get('r3')).toMatchObject({ status: 'ready', residency: 'queued' });
    expect(advanced.filter((n) => n.residency === 'resident')).toHaveLength(2);

    // unskipDownstreamDagNodes restores multi-hop skipped chain without altering root or unrelated nodes
    const unskipped = unskipDownstreamDagNodes(
      advanced.map((n) => (n.id === 'b' ? { ...n, status: 'running', residency: 'resident' } : n)),
      'b',
    );
    const unskippedById = new Map(unskipped.map((n) => [n.id, n]));
    expect(unskippedById.get('b')).toMatchObject({ status: 'running', residency: 'resident' });
    expect(unskippedById.get('c')).toMatchObject({ status: 'pending', residency: 'queued' });
    expect(unskippedById.get('d')).toMatchObject({ status: 'pending', residency: 'queued' });
    expect(unskippedById.get('a')).toMatchObject({ status: 'failed', residency: 'persisted_only' });

    // finalizeDagNodes converts running -> failed, pending/ready -> skipped on failed/aborted, and releases residency
    const finalizedAborted = finalizeDagNodes(unskipped, 'aborted');
    expect(finalizedAborted.every((n) => n.residency === 'persisted_only')).toBe(true);
    expect(finalizedAborted.find((n) => n.id === 'b')?.status).toBe('failed');
    expect(finalizedAborted.find((n) => n.id === 'c')?.status).toBe('skipped');
    expect(finalizedAborted.find((n) => n.id === 'd')?.status).toBe('skipped');
    expect(finalizedAborted.find((n) => n.id === 'r1')?.status).toBe('skipped');

    const finalizedCompleted = finalizeDagNodes(unskipped, 'completed');
    expect(finalizedCompleted.every((n) => n.residency === 'persisted_only')).toBe(true);
    expect(finalizedCompleted.find((n) => n.id === 'a')?.status).toBe('failed');
    expect(finalizedCompleted.find((n) => n.id === 'b')?.status).toBe('completed');
    expect(finalizedCompleted.find((n) => n.id === 'c')?.status).toBe('completed');
  });
});

describe('@osmat/harness — Interactive Run Traces & Live/Zero-Mock Turn Streamer', () => {
  it('builds structurally valid mode traces with financial approval_gate on checkout prompts', () => {
    const diy = makeDiy();
    const piTrace = buildInteractiveRunTrace({
      prompt: '分析慢查询日志，重构缓存索引模块并运行单测验证',
      model: FRONTIER_MODEL,
      decision: routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('分析慢查询日志，重构缓存索引模块并运行单测验证'), diy, 'pi-sovereign')
    });
    expect(piTrace[0]?.systemDelta?.cachePrefixPreserved).toBe(true);
    const compactionNode = piTrace.find((e) => e.kind === 'compaction');
    expect(compactionNode!.compaction!.tokensAfter).toBeLessThan(compactionNode!.compaction!.tokensBefore);

    const guardedTrace = buildInteractiveRunTrace({
      prompt: '修复阈值越界 bug',
      model: WEAK_TEXT_ONLY_MODEL,
      decision: routeTaskAndModel(WEAK_TEXT_ONLY_MODEL, analyzeTaskPrompt('修复阈值越界 bug'), diy, 'omo-guarded')
    });
    expect(guardedTrace.some((e) => e.toolName === 'hashline_edit')).toBe(true);
    expect(guardedTrace.at(-1)?.receiptCheck?.passed).toBe(true);

    const finPrompt = '在淘宝和京东多平台比价笔记本电脑，自动加购并进入收银台下单支付';
    const dagTrace = buildInteractiveRunTrace({
      prompt: finPrompt,
      model: FRONTIER_MODEL,
      decision: routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(finPrompt, 'android'), diy, 'omo-dag')
    });
    expect(dagTrace.some((e) => e.kind === 'approval_gate')).toBe(true);
  });

  it('streams live API turns via fetch, honors AbortSignal immediately, and fails honestly when offline or unconfigured', async () => {
    const prompt = '检查模块导出契约';
    const decision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt), makeDiy());

    const preAborted = new AbortController();
    preAborted.abort();
    const abortedEmitted: SessionTreeEntry[] = [];
    const abortedRes = await streamLiveOrSimulatedTurn({
      prompt,
      model: FRONTIER_MODEL,
      decision,
      diy: makeDiy(),
      onEntry: (e) => abortedEmitted.push(e),
      signal: preAborted.signal
    });
    expect(abortedRes.ok).toBe(false);
    expect(abortedRes.entries).toHaveLength(0);
    expect(abortedEmitted).toHaveLength(0);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '导出契约核对无误。', reasoning_content: '已检查 index.ts' } }],
          usage: { total_tokens: 188 }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const liveStreamed: SessionTreeEntry[] = [];
    const liveRes = await streamLiveOrSimulatedTurn({
      prompt,
      model: FRONTIER_MODEL,
      decision,
      diy: makeDiy({ liveApiEndpoint: 'https://mock-magpie.local/v1/', liveApiKey: 'test-token' }),
      onEntry: (e) => liveStreamed.push(e)
    });
    expect(liveRes.usedLiveApi).toBe(true);
    expect(liveStreamed.at(-1)?.content).toBe('导出契约核对无误。');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [calledUrl, reqInit] = fetchSpy.mock.calls[0]!;
    expect(calledUrl).toBe('https://mock-magpie.local/v1/chat/completions');
    const headers = reqInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-token');
    expect(headers['X-Magpie-Session']).toMatch(/^osmat-/);

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('Failed to fetch'));
    const fallbackStreamed: SessionTreeEntry[] = [];
    const fallbackRes = await streamLiveOrSimulatedTurn({
      prompt,
      model: FRONTIER_MODEL,
      decision,
      diy: makeDiy({ liveApiEndpoint: 'https://offline-magpie.local/v1' }),
      onEntry: (e) => fallbackStreamed.push(e)
    });
    expect(fallbackRes.ok).toBe(false);
    expect(fallbackRes.usedLiveApi).toBe(false);
    expect(fallbackRes.error).toContain('UPSTREAM_UNREACHABLE');
    expect(fallbackRes.entries).toHaveLength(1);
    expect(fallbackRes.entries[0]?.id).toBe('live-error-00');

    const uncfgStreamed: SessionTreeEntry[] = [];
    const uncfgRes = await streamLiveOrSimulatedTurn({
      prompt: '切歌',
      model: FRONTIER_MODEL,
      decision,
      diy: makeDiy({ liveApiEndpoint: '' }),
      onEntry: (e) => uncfgStreamed.push(e)
    });
    expect(uncfgRes.ok).toBe(false);
    expect(uncfgRes.usedLiveApi).toBe(false);
    expect(uncfgRes.error).toContain('UPSTREAM_UNCONFIGURED');
    expect(uncfgStreamed.length).toBe(1);
  });
});

describe('@osmat/harness — Surface-strict routing & unified host tool filtering', () => {
  const PHONE_TOOLS = [
    'termux_exec',
    'phone_screen_launch',
    'phone_screen_observe',
    'phone_screen_act',
    'android_media_control'
  ];
  const DESKTOP_TOOLS = ['desktop_inspect', 'desktop_act'];

  it('keeps desktop and web UI-keyword prompts off phone-direct-api while preserving Android and explicit DIY routing', () => {
    const diy = makeDiy();
    for (const prompt of ['帮我看看购物车页面的布局问题', '暂停按钮点击没反应', 'Fix the deeplink handler on login']) {
      const desktopDecision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'desktop'), diy);
      expect(desktopDecision.executionPlane).toBe('workstation-remote');

      const webDecision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'web'), diy);
      expect(webDecision.executionPlane).toBe('cloud-hub');

      const androidDecision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt(prompt, 'android'), diy);
      expect(androidDecision.executionPlane).toBe('phone-direct-api');
    }

    const explicitPhoneDiy = makeDiy({ defaultExecutionPlane: 'phone-direct-api' });
    const forced = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('检查桌面配置', 'desktop'), explicitPhoneDiy);
    expect(forced.executionPlane).toBe('phone-direct-api');

    const checkoutDesktop = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('帮我排查购物车下单付款按钮', 'desktop'), diy);
    expect(checkoutDesktop.executionPlane).toBe('workstation-remote');
    expect(checkoutDesktop.enabledGuards).toContain('financial-checkout-fence');
  });

  it('enforces unified host filtering across readonlyOnly, !tiered, pi-sovereign, and OMO while preserving zero-option catalog', () => {
    const diy = makeDiy();
    const piDesktop = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('帮我看看购物车页面的布局问题', 'desktop'), diy, 'pi-sovereign');
    const omoGuarded = routeTaskAndModel(WEAK_TEXT_ONLY_MODEL, analyzeTaskPrompt('检查配置', 'desktop'), diy, 'omo-guarded');
    const omoDag = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('检查配置', 'desktop'), diy, 'omo-dag');
    const androidDecision = routeTaskAndModel(FRONTIER_MODEL, analyzeTaskPrompt('打开学习通刷课', 'android'), diy, 'pi-sovereign');

    // Legacy zero-option calls return the full 26/25 catalog without colliding with host-filtered cache entries.
    const unfiltered = buildHarnessToolSchemas(piDesktop);
    const desktopUntiered = buildHarnessToolSchemas(piDesktop, { surface: 'desktop', adbConnected: false });
    expect(unfiltered).toHaveLength(26);
    expect(buildHarnessToolSchemas({ ...piDesktop, selfCompactionEnabled: false })).toHaveLength(25);
    expect(buildHarnessToolSchemas(piDesktop)).toBe(unfiltered);
    expect(desktopUntiered.map((s) => s.name)).not.toEqual(expect.arrayContaining(PHONE_TOOLS));
    expect(desktopUntiered.map((s) => s.name)).toEqual(expect.arrayContaining(DESKTOP_TOOLS));

    // Desktop pi-sovereign without ADB exposes 7 core tools and zero Android tools.
    const piTiered = buildHarnessToolSchemas(piDesktop, { tiered: true, surface: 'desktop', adbConnected: false });
    expect(piTiered).toHaveLength(7);
    for (const phoneTool of PHONE_TOOLS) {
      expect(piTiered.some((s) => s.name === phoneTool)).toBe(false);
    }

    // Desktop OMO modes omit all 5 dead Android tools; omo-guarded also omits codemode in both tiered and untiered host-filtered builds.
    for (const tiered of [true, false]) {
      const guardedNames = buildHarnessToolSchemas(omoGuarded, { tiered, surface: 'desktop', adbConnected: false }).map((s) => s.name);
      const dagNames = buildHarnessToolSchemas(omoDag, { tiered, surface: 'desktop', adbConnected: false }).map((s) => s.name);
      for (const phoneTool of PHONE_TOOLS) {
        expect(guardedNames).not.toContain(phoneTool);
        expect(dagNames).not.toContain(phoneTool);
      }
      expect(guardedNames).not.toContain('codemode');
      expect(dagNames).toContain('codemode');
      expect(guardedNames).toEqual(expect.arrayContaining(DESKTOP_TOOLS));
      expect(dagNames).toEqual(expect.arrayContaining(DESKTOP_TOOLS));
    }

    // Desktop with ADB connected retains phone tools; readonlyOnly honors host capabilities.
    const adbUntiered = buildHarnessToolSchemas(piDesktop, { surface: 'desktop', adbConnected: true }).map((s) => s.name);
    expect(adbUntiered).toEqual(expect.arrayContaining([...PHONE_TOOLS, ...DESKTOP_TOOLS]));
    const roNoAdb = buildHarnessToolSchemas(piDesktop, { readonlyOnly: true, surface: 'desktop', adbConnected: false }).map((s) => s.name);
    expect(roNoAdb).toContain('desktop_inspect');
    expect(roNoAdb).not.toContain('phone_screen_observe');
    const roWithAdb = buildHarnessToolSchemas(piDesktop, { readonlyOnly: true, surface: 'desktop', adbConnected: true }).map((s) => s.name);
    expect(roWithAdb).toEqual(expect.arrayContaining(['desktop_inspect', 'phone_screen_observe']));

    // Android surface strips desktop tools across all branches while retaining phone tools.
    const androidUntiered = buildHarnessToolSchemas(androidDecision, { surface: 'android' }).map((s) => s.name);
    expect(androidUntiered).toEqual(expect.arrayContaining(PHONE_TOOLS));
    expect(androidUntiered).not.toContain('desktop_inspect');
    expect(androidUntiered).not.toContain('desktop_act');
    const roAndroid = buildHarnessToolSchemas(androidDecision, { readonlyOnly: true, surface: 'android' }).map((s) => s.name);
    expect(roAndroid).toContain('phone_screen_observe');
    expect(roAndroid).not.toContain('desktop_inspect');
  });

  it('activates multimodal-context-firewall for explicit text-only models but not when modalities are omitted by gateway', () => {
    const diy = makeDiy();
    const task = analyzeTaskPrompt('请分析这张截图里的报错信息', 'desktop');

    const explicitTextOnly = routeTaskAndModel(WEAK_TEXT_ONLY_MODEL, task, diy);
    expect(explicitTextOnly.enabledGuards).toContain('multimodal-context-firewall');

    const bareOpenAiCompatModel = {
      ...WEAK_TEXT_ONLY_MODEL,
      id: 'anthropic/claude-sonnet-4-6',
      modalities: { input: ['text'] as Array<'text' | 'image' | 'pdf' | 'audio'>, output: ['text'] as Array<'text' | 'image'> },
      modalitiesUnknown: true,
    };
    const unknownModalities = routeTaskAndModel(bareOpenAiCompatModel, task, diy);
    expect(unknownModalities.enabledGuards).not.toContain('multimodal-context-firewall');
  });
});
