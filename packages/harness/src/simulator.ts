import type {
  HarnessDecision,
  ModelDescriptor,
  OsmatDiyProfile,
  ResolvedHarnessMode,
  SessionTreeEntry,
  TaskProfile
} from '@osmat/protocol';
import { analyzeTaskPrompt } from './adaptive-router.js';
import { buildOmoDagRunTrace } from './omo-dag.js';
import { formatHashlines, verifyAndApplyHashlineEdit, verifyClaimReceipt } from './omo-guards.js';
import { buildPiSovereignRunTrace, buildPiSovereignSections } from './pi-sovereign.js';

type PartialNode = Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>;

class EntryChainBuilder {
  private readonly items: SessionTreeEntry[] = [];
  private lastId: string | null = null;
  private seq = 0;
  private readonly baseMs = Date.now();

  constructor(
    private readonly prefix: string,
    private readonly mode: ResolvedHarnessMode,
    private readonly modelId: string
  ) {}

  append(node: PartialNode): SessionTreeEntry {
    this.seq += 1;
    const id = `${this.prefix}-${String(this.seq).padStart(2, '0')}`;
    const full: SessionTreeEntry = {
      id,
      parentId: this.lastId,
      timestamp: new Date(this.baseMs + this.seq * 120).toISOString(),
      harnessMode: this.mode,
      modelId: node.modelId ?? this.modelId,
      ...node
    };
    this.items.push(full);
    this.lastId = id;
    return full;
  }

  toolPair(
    toolName: string,
    callTitle: string,
    toolInput: Record<string, unknown>,
    resultTitle: string,
    content: string,
    extraResult?: Partial<PartialNode>
  ): void {
    this.append({
      kind: 'tool_call',
      title: callTitle,
      toolName,
      toolInput,
      toolStatus: 'completed',
      tokenEstimate: 105
    });
    this.append({
      kind: 'tool_result',
      title: resultTitle,
      toolName,
      toolStatus: 'completed',
      content,
      tokenEstimate: 145,
      ...extraResult
    });
  }

  entries(): SessionTreeEntry[] {
    return this.items;
  }
}

function appendFinancialFenceIfNeeded(
  chain: EntryChainBuilder,
  profile: TaskProfile,
  decision: HarnessDecision
): void {
  if (
    profile.sideEffectRisk !== 'critical_financial' &&
    !decision.enabledGuards.includes('financial-checkout-fence')
  ) {
    return;
  }
  chain.append({
    kind: 'approval_gate',
    title: 'StrongBox EC P-256 逐次硬件签名与收银台硬围栏',
    toolName: 'strongbox_approval_gate',
    toolStatus: 'blocked',
    content:
      '已触发 financial-checkout-fence：检测到下单/收银台/支付动作，自动点击已硬阻断并移交物理主屏由机主亲自完成生物识别与 StrongBox P-256 签名。',
    tokenEstimate: 96
  });
}

function buildOmoGuardedRunTrace(
  prompt: string,
  profile: TaskProfile,
  model: ModelDescriptor,
  decision: HarnessDecision
): SessionTreeEntry[] {
  const chain = new EntryChainBuilder('guarded', 'omo-guarded', model.id);
  const samplePath = 'src/guards/threshold.ts';
  const sampleOriginal = [
    'export function clampThreshold(raw: number): number {',
    '  if (!Number.isFinite(raw)) return 0;',
    '  return raw;',
    '}'
  ].join('\n');
  const preview = formatHashlines(samplePath, sampleOriginal);
  const line3 = preview.lines[2]!;
  const echoedReplacement = [
    `3#${line3.hash2}|  const bounded = Math.min(100, Math.max(0, raw));`,
    `3#${line3.hash2}|  return Math.round(bounded * 100) / 100;`
  ].join('\n');
  const applied = verifyAndApplyHashlineEdit(sampleOriginal, 3, line3.hash2, echoedReplacement);
  const hasFinancialFence =
    profile.sideEffectRisk === 'critical_financial' || decision.enabledGuards.includes('financial-checkout-fence');

  chain.append({
    kind: 'system_delta',
    title: 'OMO 轻量提示词 + 重型确定性护栏激活',
    systemDelta: {
      sectionsChanged: { guard_mode: `active_guards=${decision.enabledGuards.join(',')}` },
      toolsAdded: decision.activeTools,
      toolsRemoved: [],
      cachePrefixPreserved: true
    },
    content: `为 ${model.displayName} 挂载 Hashline 哈希锚点、先读后写锁与 Claim-Receipt 验真门禁。`,
    tokenEstimate: 160
  });
  chain.append({ kind: 'user', title: '用户任务指令', content: prompt, tokenEstimate: 120 });
  chain.append({
    kind: 'assistant',
    title: '受护栏约束的执行规划',
    thinking: [
      `Read-Before-Write 门禁：必须先调用 read 获取 ${samplePath} 的最新 LINE#HASH| 内容寻址锚点。`,
      `Hashline 校验策略：锁定目标行 3#${line3.hash2}，防止弱模型行号漂移或覆盖相邻逻辑。`,
      hasFinancialFence
        ? 'StrongBox 围栏：支付敏感流转已纳入 EC P-256 逐次硬件签名阻断范围。'
        : 'Boulder Todo 约束：完成编辑后必须通过单测命令解锁 Claim-Receipt 完结汇报。'
    ].join('\n'),
    content: '先读取目标文件签发 Hashline 先读令牌，再按内容哈希锚点提交受保护修改并执行单测。',
    tokenEstimate: 155
  });

  chain.toolPair(
    'read',
    '读取目标文件并签发先读令牌 (read)',
    { filePath: samplePath },
    'Hashline 内容寻址预览 (LINE#HASH|)',
    preview.lines.map((l) => l.formatted).join('\n')
  );
  chain.toolPair(
    'hashline_edit',
    '提交带哈希锚点的行级编辑 (hashline_edit)',
    { filePath: samplePath, lineNumber: 3, expectedHash2: line3.hash2, replacementLine: echoedReplacement },
    `Hashline 校验通过 (autoCorrected=${String(applied.autoCorrected)})`,
    `锚点 3#${line3.hash2} 匹配成功；已自动剥离弱模型回显的 "3#${line3.hash2}|" 前缀。\n${applied.updatedContent ?? ''}`,
    {
      diffStat: {
        additions: 2,
        deletions: 1,
        patch: [
          '@@ -1,4 +1,5 @@ export function clampThreshold(raw: number): number {',
          '   if (!Number.isFinite(raw)) return 0;',
          '-  return raw;',
          '+  const bounded = Math.min(100, Math.max(0, raw));',
          '+  return Math.round(bounded * 100) / 100;',
          ' }'
        ].join('\n')
      }
    }
  );
  chain.append({
    kind: 'tool_result',
    title: 'Boulder Todo 防半途停滞检查',
    toolName: 'boulder_todo',
    toolStatus: 'completed',
    content: '[x] 先读获取 Hashline 令牌\n[x] 完成受保护编辑\n[ ] 运行测试以解锁完结声明',
    tokenEstimate: 110
  });
  chain.toolPair(
    'bash',
    '运行确定性单测命令 (bash)',
    { command: 'npm test -- threshold.test.ts' },
    '单测执行结果',
    'PASS src/guards/threshold.test.ts (3 tests, exitCode=0)'
  );
  appendFinancialFenceIfNeeded(chain, profile, decision);

  const reply = '已完成修复，测试通过且哈希锚点校验一致。';
  chain.append({
    kind: 'assistant',
    title: '受护栏保护的完结汇报',
    thinking: [
      `Hashline 复核：锚点 3#${line3.hash2} 校验通过且弱模型前缀回显已无损清洗 (autoCorrected=${String(applied.autoCorrected)})。`,
      'Claim-Receipt 验真：hashline_edit 之后已执行 threshold.test.ts 单测且 exitCode=0。',
      hasFinancialFence
        ? 'StrongBox 状态：收银台围栏保持阻断，等待物理主屏机主生物识别确认。'
        : 'KV-Cache 状态：系统提示词静态前缀未变更，安全输出最终结论。'
    ].join('\n'),
    content: reply,
    receiptCheck: verifyClaimReceipt(reply, chain.entries()),
    tokenEstimate: 140
  });
  return chain.entries();
}

export function buildInteractiveRunTrace(params: {
  prompt: string;
  model: ModelDescriptor;
  decision: HarnessDecision;
  scenarioHint?: string;
}): SessionTreeEntry[] {
  const profile = analyzeTaskPrompt(params.prompt);
  if (params.decision.resolvedMode === 'omo-guarded') {
    return buildOmoGuardedRunTrace(params.prompt, profile, params.model, params.decision);
  }
  if (params.decision.resolvedMode === 'omo-dag') {
    return buildOmoDagRunTrace(params.prompt, profile, params.model, params.decision);
  }
  return buildPiSovereignRunTrace(params.prompt, profile, params.model, params.decision, params.scenarioHint);
}

export function buildModeSystemPrompt(
  model: ModelDescriptor,
  profile: TaskProfile,
  decision: HarnessDecision,
  diy: OsmatDiyProfile
): string {
  const base =
    decision.resolvedMode === 'pi-sovereign'
      ? Object.values(buildPiSovereignSections(model, profile, decision, diy)).join('\n')
      : decision.resolvedMode === 'omo-guarded'
        ? `Osmat Guarded Runtime: 使用确定性护栏 (${decision.enabledGuards.join(', ')})，先读校验 Hashline，完结前运行验证命令。`
        : `Osmat Frontier DAG Runtime: 先并发执行 explore/quick 节点，遇架构边界输出 ESCALATE: deep-high，终审经 Claim-Receipt 验收。`;
  return diy.customSystemPreamble.trim() && decision.resolvedMode !== 'pi-sovereign'
    ? `${base}\n${diy.customSystemPreamble.trim()}`
    : base;
}

function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function streamLiveOrSimulatedTurn(params: {
  prompt: string;
  model: ModelDescriptor;
  decision: HarnessDecision;
  diy: OsmatDiyProfile;
  onEntry: (entry: SessionTreeEntry) => void;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; entries: SessionTreeEntry[]; usedLiveApi: boolean; error?: string }> {
  const { prompt, model, decision, diy, onEntry, signal } = params;
  if (signal?.aborted) return { ok: false, entries: [], usedLiveApi: false, error: 'aborted' };

  const profile = analyzeTaskPrompt(prompt);
  const rawEndpoint = diy.liveApiEndpoint.trim();

  if (rawEndpoint.length === 0) {
    const error = 'UPSTREAM_UNCONFIGURED: liveApiEndpoint is not configured. Configure a real AI gateway endpoint.';
    const diag: SessionTreeEntry = {
      id: 'live-unconfigured-00',
      parentId: null,
      timestamp: new Date().toISOString(),
      kind: 'mode_handoff',
      harnessMode: decision.resolvedMode,
      modelId: model.id,
      title: '未配置真实模型端点',
      content: error,
      tokenEstimate: 32,
    };
    onEntry(diag);
    return { ok: false, entries: [diag], usedLiveApi: false, error };
  }

  const trimmedBase = rawEndpoint.replace(/\/+$/, '');
  const url = trimmedBase.endsWith('/chat/completions') ? trimmedBase : `${trimmedBase}/chat/completions`;
  const systemPrompt = buildModeSystemPrompt(model, profile, decision, diy);
  const sessionHeader = `osmat-${decision.resolvedMode}-${Date.now()}`;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${diy.liveApiKey.trim() || 'magpie-osmat'}`,
        'X-Magpie-Session': sessionHeader
      },
      body: JSON.stringify({
        model: model.id,
        stream: false,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt }
        ]
      }),
      signal
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
      usage?: { total_tokens?: number };
    };
    const replyContent = payload.choices?.[0]?.message?.content?.trim() || '（在线模型返回空内容）';
    const reasoning = payload.choices?.[0]?.message?.reasoning_content?.trim();

    const chain = new EntryChainBuilder('live', decision.resolvedMode, model.id);
    chain.append({
      kind: 'system_delta',
      title: `在线推理握手 (${decision.resolvedMode})`,
      systemDelta: {
        sectionsChanged: { live_endpoint: trimmedBase },
        toolsAdded: decision.activeTools,
        toolsRemoved: [],
        cachePrefixPreserved: true
      },
      content: `已连接 ${trimmedBase} (X-Magpie-Session=${sessionHeader})`,
      tokenEstimate: 140
    });
    chain.append({ kind: 'user', title: '用户任务指令', content: prompt, tokenEstimate: 120 });
    appendFinancialFenceIfNeeded(chain, profile, decision);
    chain.append({
      kind: 'assistant',
      title: `${model.displayName} 在线响应`,
      thinking: reasoning,
      content: replyContent,
      receiptCheck: verifyClaimReceipt(replyContent, chain.entries()),
      tokenEstimate: payload.usage?.total_tokens ?? Math.max(64, Math.ceil(replyContent.length / 3))
    });

    if (signal?.aborted) return { ok: false, entries: [], usedLiveApi: true, error: 'aborted' };
    const liveEntries = chain.entries();
    const emittedLive: SessionTreeEntry[] = [];
    for (const entry of liveEntries) {
      if (signal?.aborted) break;
      emittedLive.push(entry);
      onEntry(entry);
    }
    return { ok: true, entries: emittedLive, usedLiveApi: true };
  } catch (err) {
    if (signal?.aborted) return { ok: false, entries: [], usedLiveApi: false, error: 'aborted' };
    const reason = err instanceof Error ? err.message : String(err);
    const error = `UPSTREAM_UNREACHABLE: request to ${url} failed (${reason})`;
    const diagnostic: SessionTreeEntry = {
      id: 'live-error-00',
      parentId: null,
      timestamp: new Date().toISOString(),
      kind: 'mode_handoff',
      harnessMode: decision.resolvedMode,
      modelId: model.id,
      title: '在线模型请求失败',
      content: error,
      tokenEstimate: 48
    };
    onEntry(diagnostic);
    return { ok: false, entries: [diagnostic], usedLiveApi: false, error };
  }
}
