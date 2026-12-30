import {
  ESTIMATED_TOKENS_PER_IMAGE,
  projectActiveBranchEntries,
  type ContextEditPayload,
  type HarnessDecision,
  type ModelDescriptor,
  type OsmatDiyProfile,
  type SessionTreeEntry,
  type SystemPromptDelta,
  type TaskProfile,
  type WireProtocol
} from '@osmat/protocol';
import { PI_CORE_TOOLS } from './adaptive-router.js';
import { estimateDocumentsTokens } from './document-tokens.js';
import { verifyClaimReceipt } from './omo-guards.js';

const IMMUTABLE_PREFIX_KEYS = new Set(['core_identity', 'system_root', 'immutable_preamble']);

function uniqueSorted(items: string[]): string[] {
  return Array.from(new Set(items)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function sessionBranch(entries: SessionTreeEntry[], leafId: string | null): SessionTreeEntry[] {
  return projectActiveBranchEntries(entries, leafId);
}

/**
 * Computes an incremental transcript SystemPromptDelta between consecutive turns
 * so KV-cache prefixes stay intact when appending late tool discoveries or state updates.
 */
export function buildPiSystemDelta(
  prevSections: Record<string, string>,
  nextSections: Record<string, string>,
  prevTools: string[],
  nextTools: string[]
): SystemPromptDelta {
  const sectionsChanged: Record<string, string | null> = {};
  let rootMutated = false;

  for (const [key, nextVal] of Object.entries(nextSections)) {
    if (!(key in prevSections)) {
      sectionsChanged[key] = nextVal;
    } else if (prevSections[key] !== nextVal) {
      sectionsChanged[key] = nextVal;
      if (IMMUTABLE_PREFIX_KEYS.has(key)) {
        rootMutated = true;
      }
    }
  }

  for (const key of Object.keys(prevSections)) {
    if (!(key in nextSections)) {
      sectionsChanged[key] = null;
      if (IMMUTABLE_PREFIX_KEYS.has(key)) {
        rootMutated = true;
      }
    }
  }

  const prevSet = new Set(prevTools);
  const nextSet = new Set(nextTools);

  const toolsAdded = uniqueSorted(nextTools.filter((tool) => !prevSet.has(tool)));
  const toolsRemoved = uniqueSorted(prevTools.filter((tool) => !nextSet.has(tool)));

  const cachePrefixPreserved = !rootMutated && toolsRemoved.length === 0;

  return {
    sectionsChanged,
    toolsAdded,
    toolsRemoved,
    cachePrefixPreserved
  };
}

export { ESTIMATED_TOKENS_PER_IMAGE };

export function estimateEntryPayloadTokens(entry: SessionTreeEntry, protocol?: WireProtocol): number {
  let textLen =
    (entry.content?.length ?? 0) +
    (entry.title?.length ?? 0) +
    (entry.toolInput ? JSON.stringify(entry.toolInput).length : 0);

  if (entry.kind === 'assistant') {
    if (!protocol) {
      if (entry.thinkingBlocks?.length) {
        for (const block of entry.thinkingBlocks) {
          if (block.type === 'redacted_thinking') {
            textLen += block.data.length;
          } else {
            textLen +=
              block.thinking.length +
              (block.signature?.length ?? 0) +
              (block.thoughtSignature?.length ?? 0);
          }
        }
      } else {
        textLen +=
          (entry.thinking?.length ?? 0) +
          (entry.thinkingSignature?.length ?? 0) +
          (entry.redactedThinking?.length ?? 0);
      }
    } else {
      const signed = protocol === 'anthropic-messages' || protocol === 'gemini-generate-content';
      if (signed && entry.thinkingBlocks?.length) {
        for (const block of entry.thinkingBlocks) {
          if (block.type === 'redacted_thinking') {
            if (protocol === 'anthropic-messages') textLen += block.data.length;
          } else {
            const signature = protocol === 'anthropic-messages' ? block.signature : block.thoughtSignature;
            if (signature) textLen += block.thinking.length + signature.length;
          }
        }
      } else if (protocol === 'anthropic-messages') {
        if (entry.thinkingSignature) textLen += entry.thinkingSignature.length + (entry.thinking?.length ?? 0);
        textLen += entry.redactedThinking?.length ?? 0;
      } else if (protocol === 'openai-completions' && entry.toolCalls?.length) {
        textLen += entry.thinking?.length ?? 0;
      }
    }

    for (const call of entry.toolCalls ?? []) {
      const argsLen = (call.inputJson || (call.input ? JSON.stringify(call.input) : '')).length;
      textLen += call.id.length + call.name.length + argsLen + 24;
      if (!protocol || protocol === 'gemini-generate-content') {
        textLen += call.thoughtSignature?.length ?? 0;
      }
    }
  } else {
    textLen += entry.thinking?.length ?? 0;
  }

  const imageTokens =
    entry.kind !== 'assistant' ? (entry.images?.length ?? 0) * ESTIMATED_TOKENS_PER_IMAGE : 0;
  const documentTokens =
    entry.kind === 'user' ? estimateDocumentsTokens(entry.documents) : 0;
  return Math.max(12, Math.ceil(textLen / 4) + 12) + imageTokens + documentTokens;
}

export function estimateEntryTokens(entry: SessionTreeEntry): number {
  if (typeof entry.tokenEstimate === 'number' && entry.tokenEstimate >= 0) {
    return entry.tokenEstimate;
  }
  return estimateEntryPayloadTokens(entry);
}

/**
 * Walks parentId from leafId back to root on an append-only SessionTreeEntry[] graph,
 * then applies the latest compaction checkpoint (firstKeptEntryId) and context_edit
 * (fold / omit) directives to reconstruct the active context window and token count.
 */
export function projectSessionBranch(entries: SessionTreeEntry[], leafId: string | null) {
  return projectBranchEntries(sessionBranch(entries, leafId));
}

export function projectBranchEntries(branch: SessionTreeEntry[]) {
  let latestCompactionIdx = -1;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const candidate = branch[i];
    if (candidate?.kind === 'compaction' && candidate.compaction && !candidate.compaction.foldOnly) {
      latestCompactionIdx = i;
      break;
    }
  }

  let workingSlice: SessionTreeEntry[];
  let compactionApplied = false;

  if (latestCompactionIdx >= 0) {
    compactionApplied = true;
    const compactionEntry = branch[latestCompactionIdx]!;
    const firstKeptId = compactionEntry.compaction?.firstKeptEntryId ?? null;

    if (firstKeptId === null) {
      workingSlice = branch.slice(latestCompactionIdx);
    } else {
      const firstKeptIdx = branch.findIndex((item) => item.id === firstKeptId);
      if (firstKeptIdx === -1) {
        workingSlice = branch.slice(latestCompactionIdx);
      } else if (firstKeptIdx <= latestCompactionIdx) {
        workingSlice = branch.slice(firstKeptIdx);
      } else {
        workingSlice = [compactionEntry, ...branch.slice(firstKeptIdx)];
      }
    }
  } else {
    workingSlice = branch;
  }

  let editsByTarget: Map<string, ContextEditPayload> | null = null;
  for (let i = 0; i < workingSlice.length; i += 1) {
    const entry = workingSlice[i]!;
    if (entry.kind === 'context_edit' && entry.contextEdit) {
      if (!editsByTarget) editsByTarget = new Map();
      editsByTarget.set(entry.contextEdit.targetEntryId, entry.contextEdit);
    }
  }

  const latestCompactionEntry = latestCompactionIdx >= 0 ? branch[latestCompactionIdx]! : null;
  const activeEntries: SessionTreeEntry[] = [];
  let estimatedTokens = 0;
  for (let i = 0; i < workingSlice.length; i += 1) {
    const entry = workingSlice[i]!;
    if (entry.kind === 'context_edit') continue;
    if (entry.kind === 'compaction' && (entry.compaction?.foldOnly || (latestCompactionEntry !== null && entry !== latestCompactionEntry))) continue;
    const edit = editsByTarget?.get(entry.id);
    if (!edit) {
      activeEntries.push(entry);
      estimatedTokens += estimateEntryTokens(entry);
      continue;
    }
    if (edit.action === 'omit') continue;
    const reducedTokens = Math.max(16, estimateEntryTokens(entry) - Math.max(0, edit.savedTokens));
    activeEntries.push({
      ...entry,
      images: undefined,
      content: edit.foldedSummary ?? '[context folded]',
      tokenEstimate: reducedTokens
    });
    estimatedTokens += reducedTokens;
  }

  return { activeEntries, estimatedTokens, compactionApplied };
}

/**
 * Builds clean-room Pi Sovereign minimal prompt sections for incremental caching.
 */
export function buildPiSovereignSections(
  model: ModelDescriptor,
  profile: TaskProfile,
  decision: HarnessDecision,
  diy: OsmatDiyProfile
): Record<string, string> {
  const sections: Record<string, string> = {
    core_identity:
      'Osmat Sovereign Runtime: 保持极简正交工具调用（read/edit/write/bash），按需通过 tool_search 发现扩展能力。',
    execution_plane: `plane=${decision.executionPlane}; surface=${profile.targetSurface}; model=${model.id}`
  };
  if (decision.selfCompactionEnabled) {
    sections.self_compaction = `允许在阶段性里程碑或上下文达到 ${diy.compactionThresholdPct}% 时主动调用 context_checkpoint 折叠陈旧工具输出。`;
  }
  if (diy.customSystemPreamble.trim().length > 0) {
    sections.diy_preamble = diy.customSystemPreamble.trim();
  }
  return sections;
}

/**
 * Generates an inspectable Pi Sovereign session trace demonstrating incremental
 * SystemPromptDelta, lean thinking, core tools, and autonomous self-compaction.
 */
export function buildPiSovereignRunTrace(
  prompt: string,
  profile: TaskProfile,
  model: ModelDescriptor,
  decision: HarnessDecision,
  scenarioHint?: string
): SessionTreeEntry[] {
  const items: SessionTreeEntry[] = [];
  let lastId: string | null = null;
  let seq = 0;
  const baseMs = Date.now();

  const push = (node: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>): SessionTreeEntry => {
    seq += 1;
    const id = `pi-${String(seq).padStart(2, '0')}`;
    const entry: SessionTreeEntry = {
      id,
      parentId: lastId,
      timestamp: new Date(baseMs + seq * 120).toISOString(),
      harnessMode: 'pi-sovereign',
      modelId: node.modelId ?? model.id,
      ...node
    };
    items.push(entry);
    lastId = id;
    return entry;
  };

  const baseSections = {
    core_identity: `Osmat 核心工具 ${PI_CORE_TOOLS.join(', ')}，按需发现其他工具。`
  };
  const nextSections = {
    ...baseSections,
    execution_plane: `plane=${decision.executionPlane}; surface=${profile.targetSurface}`,
    ...(decision.selfCompactionEnabled ? { checkpoint_policy: '主动触发 context_checkpoint 折叠噪音并压缩上下文。' } : {})
  };

  push({
    kind: 'system_delta',
    title: 'Pi 增量系统消息前缀对齐',
    systemDelta: buildPiSystemDelta(baseSections, nextSections, [...PI_CORE_TOOLS], decision.activeTools),
    content: 'KV-Cache 静态前缀保持命中，仅向转录流追加执行平面增量段落。',
    tokenEstimate: 180
  });
  push({ kind: 'user', title: '用户任务指令', content: prompt, tokenEstimate: 140 });
  const hasFinancialFence =
    profile.sideEffectRisk === 'critical_financial' || decision.enabledGuards.includes('financial-checkout-fence');

  push({
    kind: 'assistant',
    title: '主权极简规划',
    thinking: [
      `KV-Cache 前缀审校：锁定 core_identity 静态前缀，仅经 SystemPromptDelta 注入 ${decision.executionPlane} 执行平面。`,
      `正交工具预算：推理强度=${decision.recommendedEffort}，大体积探查输出将在里程碑后通过 context_checkpoint 主动折叠。`,
      hasFinancialFence
        ? 'StrongBox 边界：检测到支付/收银台敏感风险，挂载 EC P-256 硬件签名围栏并阻断自动点击。'
        : '收敛路径：先读上下文切片 -> 最小正交 edit -> vitest 回归验真。'
    ].join('\n'),
    content:
      profile.requiresMobileActuation && !profile.requiresRepoOrShell
        ? '先通过 tool_search 按需加载移动端快路径能力，再执行归一化批处理步骤。'
        : '先定位目标模块上下文，完成最小侵入修改后执行确定性校验。',
    tokenEstimate: 220
  });

  const isLocalMobile = profile.requiresMobileActuation && !profile.requiresRepoOrShell;
  const probeTool = isLocalMobile ? 'tool_search' : 'read';
  push({
    kind: 'tool_call',
    title: isLocalMobile ? '发现移动端延迟工具 (tool_search)' : '读取关键源码上下文 (read)',
    toolName: probeTool,
    toolInput: isLocalMobile ? { query: 'mobile transport vscreen' } : { filePath: 'packages/harness/src/session-window.ts' },
    toolStatus: 'completed',
    tokenEstimate: 160
  });
  const verboseExploration = push({
    kind: 'tool_result',
    title: '大体积探查输出',
    toolName: probeTool,
    toolStatus: 'completed',
    content: '已载入完整调用图、历史快照与 48 个符号交叉引用明细（原始探查载荷约 16,800 tokens）。',
    tokenEstimate: 16800
  });

  const keptAnchor = push({
    kind: 'tool_call',
    title: '应用最小正交变更 (edit)',
    toolName: 'edit',
    toolInput: { filePath: 'packages/harness/src/session-window.ts' },
    toolStatus: 'completed',
    tokenEstimate: 460
  });
  push({
    kind: 'tool_result',
    title: '编辑写入完成',
    toolName: 'edit',
    toolStatus: 'completed',
    diffStat: {
      additions: 6,
      deletions: 2,
      patch: [
        '@@ -18,6 +18,10 @@ export function compactWindow(entries: SessionTreeEntry[]) {',
        '   const cached = windowCache.get(entries.at(-1)?.id ?? "");',
        '-  if (cached) return cached.value;',
        '-  return buildActiveSlice(entries);',
        '+  if (cached && cached.remainingTtlMs() > 5_000) {',
        '+    return cached.value;',
        '+  }',
        '+  const slice = buildActiveSlice(entries);',
        '+  windowCache.set(slice.headId, { value: slice, ttlMs: 30_000 });',
        '+  return slice;',
        ' }'
      ].join('\n')
    },
    content: 'Updated packages/harness/src/session-window.ts (+6 -2)',
    tokenEstimate: 460
  });

  if (decision.selfCompactionEnabled && (profile.estimatedComplexity !== 'simple' || prompt.trim().length >= 16 || Boolean(scenarioHint))) {
    push({
      kind: 'tool_call',
      title: '模型自主里程碑检查点 (context_checkpoint)',
      toolName: 'context_checkpoint',
      toolInput: { reason: '阶段性探查结束，主动回收大体积只读上下文' },
      toolStatus: 'completed',
      tokenEstimate: 180
    });
    push({
      kind: 'context_edit',
      title: '折叠历史探查大载荷 (fold)',
      contextEdit: {
        targetEntryId: verboseExploration.id,
        action: 'fold',
        foldedSummary: '[已由 context_checkpoint 折叠：保留 session-window.ts 关键行锚点与接口签名]',
        savedTokens: 16480
      },
      tokenEstimate: 0
    });
    push({
      kind: 'compaction',
      title: '自主检查点压缩 (18,420 -> 3,180 tokens)',
      compaction: {
        trigger: 'model-self-checkpoint',
        goal: prompt,
        constraints: ['保持 KV-Cache 前缀稳定', '严守单文件行数红线'],
        done: ['完成依赖扫描与 session-window.ts 最小化修改'],
        inProgress: ['运行单元测试确认行为一致性'],
        keyDecisions: ['通过增量 SystemPromptDelta 替代重写系统提示词'],
        nextSteps: ['执行测试并输出精简结论'],
        readFiles: ['packages/harness/src/session-window.ts'],
        modifiedFiles: ['packages/harness/src/session-window.ts'],
        tokensBefore: 18420,
        tokensAfter: 3180,
        firstKeptEntryId: keptAnchor.id
      },
      content: '上下文窗口由 18,420 tokens 主动压缩至 3,180 tokens (-82.7%)。',
      tokenEstimate: 2080
    });
  }

  push({ kind: 'tool_call', title: '执行回归验证 (bash)', toolName: 'bash', toolInput: { command: 'npx vitest run packages/harness' }, toolStatus: 'completed', tokenEstimate: 110 });
  push({ kind: 'tool_result', title: '验证命令通过', toolName: 'bash', toolStatus: 'completed', content: 'PASS packages/harness/test/harness.test.ts (exitCode=0)', tokenEstimate: 140 });

  if (profile.sideEffectRisk === 'critical_financial' || decision.enabledGuards.includes('financial-checkout-fence')) {
    push({
      kind: 'approval_gate',
      title: 'StrongBox EC P-256 逐次硬件签名与收银台硬围栏',
      toolName: 'strongbox_approval_gate',
      toolStatus: 'blocked',
      content: '已触发 financial-checkout-fence：收银台支付已阻断自动点击并移交物理主屏由机主亲自完成签名确认。',
      tokenEstimate: 96
    });
  }

  const finalReply = '已完成核心逻辑收敛，全部验证测试通过。';
  push({
    kind: 'assistant',
    title: 'Pi 主权模式完结响应',
    thinking: [
      `上下文健康度：KV-Cache 前缀持续命中，${decision.selfCompactionEnabled ? '陈旧探查载荷已折叠回收' : '窗口保持轻量正交'}。`,
      'Claim-Receipt 核验：编辑节点之后已执行 vitest 且 exitCode=0，满足完结声明门禁。',
      hasFinancialFence ? 'StrongBox 审计：收银台动作已阻断并移交机主物理主屏。' : '输出精简工程结论并归档会话节点。'
    ].join('\n'),
    content: finalReply,
    receiptCheck: verifyClaimReceipt(finalReply, items),
    tokenEstimate: 190
  });
  return items;
}
