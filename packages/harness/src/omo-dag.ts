import type {
  DagNodeState,
  HarnessDecision,
  ModelDescriptor,
  SessionTreeEntry,
  TaskCategory,
  TaskProfile
} from '@osmat/protocol';
import { verifyClaimReceipt } from './omo-guards.js';

const VALID_CATEGORIES = new Set<TaskCategory>([
  'quick',
  'unspecified-low',
  'unspecified-high',
  'visual-engineering',
  'deep-low',
  'deep-high',
  'ultrabrain',
  'mobile-operator',
  'multimodal-looker'
]);

const ESCALATE_SIGNAL_RE = /\bESCALATE\s*:\s*([a-z-]+)(?:\s*[—\-:|]\s*(.+))?/i;

export function cloneDagNodes(nodes: DagNodeState[]): DagNodeState[] {
  return nodes.map((node) => ({
    ...node,
    dependsOn: [...node.dependsOn]
  }));
}

/**
 * Parses clean-room `ESCALATE: <category>` worker boundary handoff signals.
 */
export function parseEscalationSignal(
  workerOutput: string
): { targetCategory: TaskCategory; reason: string } | null {
  const match = workerOutput.match(ESCALATE_SIGNAL_RE);
  if (!match || !match[1]) {
    return null;
  }
  const candidate = match[1].trim().toLowerCase() as TaskCategory;
  if (!VALID_CATEGORIES.has(candidate)) {
    return null;
  }
  return {
    targetCategory: candidate,
    reason: match[2]?.trim() || `触发架构复杂度边界，升级至 ${candidate} 节点处理。`
  };
}

function isTermuxLocalModel(model: ModelDescriptor): boolean {
  return model.id.trim().toLowerCase().startsWith('local/') || model.provider.trim().toLowerCase() === 'termux-local';
}

function isVirtualGroupModel(model: ModelDescriptor): boolean {
  return Boolean(model.isVirtualGroup) || model.id.trim().toLowerCase().startsWith('group/') || model.provider.trim().toLowerCase() === 'magpie-group';
}

function isOpenAiCompatPath(endpointBase?: string): boolean {
  return Boolean(endpointBase && /\/openai(?:\/|$)/i.test(endpointBase.trim()));
}

function isDirectSingleProviderEndpoint(endpointBase?: string): boolean {
  const clean = (endpointBase ?? '').trim();
  if (!clean) return false;
  if (isOpenAiCompatPath(clean)) return true;
  try {
    const parsed = new URL(/^https?:\/\//i.test(clean) ? clean : `https://${clean}`);
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'api.openai.com' ||
      host === 'api.anthropic.com' ||
      host === 'generativelanguage.googleapis.com' ||
      host.endsWith('.openai.azure.com')
    );
  } catch {
    const lower = clean.toLowerCase();
    return (
      lower.includes('api.openai.com') ||
      lower.includes('api.anthropic.com') ||
      lower.includes('generativelanguage.googleapis.com') ||
      lower.includes('.openai.azure.com')
    );
  }
}

function normalizeModelProvider(model: ModelDescriptor): string {
  const raw = (model.provider || '').trim().toLowerCase();
  const fromId = model.id.includes('/') ? (model.id.split('/')[0] ?? '').trim().toLowerCase() : '';
  const candidate = raw && raw !== 'unknown' ? raw : fromId;
  if (candidate === 'gemini' || candidate === 'google-gemini' || candidate === 'google-ai') return 'google';
  if (candidate === 'azure-openai' || candidate === 'openai-compat') return 'openai';
  return candidate;
}

function isCompatibleWireApi(
  primaryWireApi: ModelDescriptor['preferredWireApi'],
  candidateWireApi: ModelDescriptor['preferredWireApi'],
  endpointBase?: string,
): boolean {
  if (candidateWireApi === primaryWireApi) return true;
  const isOpenAiFamily = (api: ModelDescriptor['preferredWireApi']): boolean =>
    api === 'openai-responses' || api === 'openai-completions';
  if (isOpenAiCompatPath(endpointBase)) {
    return candidateWireApi === 'openai-completions' && isOpenAiFamily(primaryWireApi);
  }
  return isOpenAiFamily(primaryWireApi) && isOpenAiFamily(candidateWireApi);
}

/**
 * Pure isomorphic compatibility filter for OMO-DAG candidate models:
 * - Excludes `termux-local` (`local/*`) and virtual group (`group/*`) models unless `primaryModel` belongs to them.
 * - On direct single-provider endpoints, restricts candidates to the same normalized provider and compatible wire API.
 */
function filterCompatibleDagModels(
  primaryModel: ModelDescriptor,
  availableModels: readonly ModelDescriptor[],
  endpointBase?: string,
): ModelDescriptor[] {
  const primaryIsLocal = isTermuxLocalModel(primaryModel);
  const primaryIsGroup = isVirtualGroupModel(primaryModel);
  const directEndpoint = isDirectSingleProviderEndpoint(endpointBase);
  const primaryProvider = directEndpoint ? normalizeModelProvider(primaryModel) : '';

  return availableModels.filter((candidate) => {
    if (isTermuxLocalModel(candidate) && !primaryIsLocal) return false;
    if (isVirtualGroupModel(candidate) && !primaryIsGroup) return false;
    if (directEndpoint) {
      if (normalizeModelProvider(candidate) !== primaryProvider) return false;
      if (!isCompatibleWireApi(primaryModel.preferredWireApi, candidate.preferredWireApi, endpointBase)) return false;
    }
    return true;
  });
}

/**
 * Dynamically binds a real `ModelDescriptor` from `availableModels` to a DAG category
 * based on `tier` and `tierScore`, falling back safely to `primaryModel`.
 */
export function resolveModelForDagCategory(
  category: TaskCategory,
  primaryModel: ModelDescriptor,
  availableModels?: ModelDescriptor[],
  endpointBase?: string,
): ModelDescriptor {
  if (!availableModels || availableModels.length === 0) return primaryModel;
  const compatible = filterCompatibleDagModels(primaryModel, availableModels, endpointBase);
  if (compatible.length === 0) return primaryModel;
  const sortedAsc = [...compatible].sort((a, b) => a.tierScore - b.tierScore);
  const sortedDesc = [...sortedAsc].reverse();

  if (category === 'quick' || category === 'unspecified-low') {
    const fast = sortedAsc.find((m) => m.tier === 'fast_weak') ?? sortedAsc[0];
    return fast ?? primaryModel;
  }
  if (category === 'multimodal-looker') {
    const visionFast = sortedAsc.find((m) => m.modalities.input.includes('image'));
    return visionFast ?? primaryModel;
  }
  if (category === 'deep-high' || category === 'ultrabrain') {
    const frontier = sortedDesc.find((m) => m.tier === 'frontier') ?? sortedDesc[0];
    return frontier && frontier.tierScore >= primaryModel.tierScore ? frontier : primaryModel;
  }
  const workhorse =
    sortedDesc.find((m) => m.tier === 'workhorse') ??
    sortedDesc.find((m) => m.id === primaryModel.id) ??
    primaryModel;
  return workhorse;
}

/**
 * Plans an initial Frontier Topological DAG tailored to TaskProfile, primary model,
 * and optional live available models catalog.
 * Wave 1 runs parallel `explore` + `quick` discovery before deep execution and final receipt gate.
 */
export function planFrontierDag(
  profile: TaskProfile,
  primaryModel: ModelDescriptor,
  availableModels?: ModelDescriptor[],
  endpointBase?: string,
): DagNodeState[] {
  const hasLiveModels = Boolean(availableModels && availableModels.length > 0);
  const fastWorkerModel = hasLiveModels
    ? resolveModelForDagCategory('quick', primaryModel, availableModels, endpointBase).id
    : primaryModel.tier === 'fast_weak'
      ? primaryModel.id
      : 'haiku-4.5-fast';
  const workhorseModel = hasLiveModels
    ? resolveModelForDagCategory('deep-low', primaryModel, availableModels, endpointBase).id
    : primaryModel.tier === 'frontier'
      ? 'sonnet-4.6-workhorse'
      : primaryModel.id;
  const frontierModel = hasLiveModels
    ? resolveModelForDagCategory('ultrabrain', primaryModel, availableModels, endpointBase).id
    : primaryModel.id;

  const exploreCategory: TaskCategory = profile.hasVisualInput
    ? 'multimodal-looker'
    : profile.requiresMobileActuation && !profile.requiresRepoOrShell
      ? 'mobile-operator'
      : 'unspecified-low';

  const nodes: DagNodeState[] = [
    {
      id: 'dag-explore',
      title: profile.requiresMobileActuation
        ? 'explore: 多平台界面锚点与能力探测'
        : 'explore: 跨模块依赖图与边界扫描',
      category: exploreCategory,
      assignedModel: fastWorkerModel,
      dependsOn: [],
      status: 'ready',
      residency: 'resident'
    },
    {
      id: 'dag-quick',
      title: 'quick: 基线契约与约束清单提取',
      category: 'quick',
      assignedModel: fastWorkerModel,
      dependsOn: [],
      status: 'ready',
      residency: 'resident'
    },
    {
      id: 'dag-deep-low',
      title: profile.requiresMobileActuation && !profile.requiresRepoOrShell
        ? 'deep-low: 归一化坐标批处理编排与风控校验'
        : 'deep-low: 核心模块实现与跨包接口对齐',
      category: 'deep-low',
      assignedModel: workhorseModel,
      dependsOn: ['dag-explore', 'dag-quick'],
      status: 'pending',
      residency: 'queued'
    }
  ];

  let gateDependencies = ['dag-deep-low'];

  if (profile.requiresMobileActuation && profile.requiresRepoOrShell) {
    nodes.push({
      id: 'dag-mobile-op',
      title: 'mobile-operator: 移动端副屏/意图协同验证',
      category: 'mobile-operator',
      assignedModel: workhorseModel,
      dependsOn: ['dag-deep-low'],
      status: 'pending',
      residency: 'queued'
    });
    gateDependencies = ['dag-mobile-op'];
  }

  nodes.push({
    id: 'dag-claim-receipt',
    title:
      profile.sideEffectRisk === 'critical_financial'
        ? 'claim-receipt: StrongBox 收银台围栏与完结凭证审计'
        : 'claim-receipt: 确定性构建测试与完结凭证门禁',
    category: primaryModel.tier === 'frontier' ? 'ultrabrain' : 'quick',
    assignedModel: frontierModel,
    dependsOn: gateDependencies,
    status: 'pending',
    residency: 'queued'
  });

  return nodes;
}

/**
 * Recomputes ready frontier and enforces bounded active worker residency
 * so completed/idle sub-agents release memory immediately (`persisted_only`).
 */
export function advanceDagFrontier(
  nodes: DagNodeState[],
  maxResident = 2
): DagNodeState[] {
  const next = cloneDagNodes(nodes);
  const byId = new Map<string, DagNodeState>();
  for (const node of next) {
    byId.set(node.id, node);
    if (
      node.status === 'completed' ||
      node.status === 'escalated' ||
      node.status === 'failed' ||
      node.status === 'skipped'
    ) {
      node.residency = 'persisted_only';
    }
  }

  let skippedChanged = true;
  while (skippedChanged) {
    skippedChanged = false;
    for (const node of next) {
      if (node.status !== 'pending' && node.status !== 'ready') {
        continue;
      }
      const hasFailedDep = node.dependsOn.some((depId) => {
        const dep = byId.get(depId);
        return dep?.status === 'failed' || dep?.status === 'skipped';
      });
      if (hasFailedDep) {
        node.status = 'skipped';
        node.residency = 'persisted_only';
        skippedChanged = true;
      }
    }
  }

  let activeResidents = 0;
  for (const node of next) {
    if (node.status === 'running') {
      node.residency = 'resident';
      activeResidents += 1;
    }
  }

  for (const node of next) {
    if (node.status !== 'pending' && node.status !== 'ready') {
      continue;
    }

    const depsSatisfied = node.dependsOn.every((depId) => {
      const dep = byId.get(depId);
      return dep?.status === 'completed' || dep?.status === 'escalated';
    });

    if (!depsSatisfied) {
      node.status = 'pending';
      node.residency = 'queued';
      continue;
    }

    node.status = 'ready';
    if (activeResidents < maxResident) {
      node.residency = 'resident';
      activeResidents += 1;
    } else {
      node.residency = 'queued';
    }
  }

  return next;
}

/**
 * Transitions all non-terminal DAG nodes into terminal statuses and releases residency
 * (`persisted_only`) when an orchestration run finishes, fails, or aborts.
 */
export function finalizeDagNodes(
  nodes: DagNodeState[],
  outcome: 'completed' | 'failed' | 'aborted'
): DagNodeState[] {
  const next = cloneDagNodes(nodes);
  for (const node of next) {
    if (
      node.status === 'completed' ||
      node.status === 'escalated' ||
      node.status === 'failed' ||
      node.status === 'skipped'
    ) {
      node.residency = 'persisted_only';
      continue;
    }
    if (outcome === 'completed') {
      node.status = 'completed';
    } else {
      node.status = node.status === 'running' ? 'failed' : 'skipped';
    }
    node.residency = 'persisted_only';
  }
  return next;
}

/**
 * Restores transitively skipped downstream nodes reachable from `rootId` back to
 * `pending` / `queued` when recovering from a partial upstream failure.
 */
export function unskipDownstreamDagNodes(
  nodes: DagNodeState[],
  rootId: string
): DagNodeState[] {
  const next = cloneDagNodes(nodes);
  const dependentsById = new Map<string, DagNodeState[]>();
  for (const node of next) {
    for (const depId of node.dependsOn) {
      const list = dependentsById.get(depId);
      if (list) {
        list.push(node);
      } else {
        dependentsById.set(depId, [node]);
      }
    }
  }

  const visited = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const children = dependentsById.get(currentId);
    if (!children) continue;
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      if (child.status === 'skipped') {
        child.status = 'pending';
        child.residency = 'queued';
      }
      queue.push(child.id);
    }
  }

  return next;
}

/**
 * Escalates an executing DAG worker (e.g. `deep-low` -> `ESCALATE: deep-high`)
 * when encountering architectural boundaries, rewiring downstream dependencies cleanly.
 */
export function escalateDagNode(
  nodes: DagNodeState[],
  nodeId: string,
  targetCategory: TaskCategory,
  reason: string,
  escalatedModelId = 'claude-opus-4.6'
): DagNodeState[] {
  const next = cloneDagNodes(nodes);
  const idx = next.findIndex((n) => n.id === nodeId);
  if (idx === -1) {
    return next;
  }

  const origin = next[idx]!;
  origin.status = 'escalated';
  origin.escalatedTo = targetCategory;
  origin.residency = 'persisted_only';
  origin.summary = `ESCALATE: ${targetCategory} — ${reason}`;

  const escalatedNodeId = `${nodeId}-escalated-${targetCategory}`;
  const existingIdx = next.findIndex((n) => n.id === escalatedNodeId);

  const currentRunning = next.filter((n) => n.status === 'running' && n.id !== escalatedNodeId).length;
  const canStartNow = currentRunning < 2;
  const escalatedNode: DagNodeState = {
    id: escalatedNodeId,
    title: `${targetCategory}: 升级接管 (${origin.title.replace(/^[a-z-]+:\s*/i, '')})`,
    category: targetCategory,
    assignedModel: escalatedModelId,
    dependsOn: [nodeId],
    status: canStartNow ? 'running' : 'ready',
    residency: canStartNow ? 'resident' : 'queued',
    summary: reason
  };

  if (existingIdx === -1) {
    next.splice(idx + 1, 0, escalatedNode);
  } else {
    next[existingIdx] = escalatedNode;
  }

  for (const node of next) {
    if (node.id === escalatedNodeId) continue;
    const depIdx = node.dependsOn.indexOf(nodeId);
    if (depIdx !== -1) {
      node.dependsOn[depIdx] = escalatedNodeId;
    }
  }

  return advanceDagFrontier(next);
}

/**
 * Generates an inspectable Frontier DAG run trace demonstrating parallel Wave 1,
 * `ESCALATE: deep-high` boundary handoff, StrongBox fence, and Claim-Receipt gate.
 */
export function buildOmoDagRunTrace(
  prompt: string,
  profile: TaskProfile,
  model: ModelDescriptor,
  decision: HarnessDecision
): SessionTreeEntry[] {
  const items: SessionTreeEntry[] = [];
  let lastId: string | null = null;
  let seq = 0;
  const baseMs = Date.now();

  const push = (node: Omit<SessionTreeEntry, 'id' | 'parentId' | 'timestamp' | 'harnessMode'>): SessionTreeEntry => {
    seq += 1;
    const id = `dag-${String(seq).padStart(2, '0')}`;
    const entry: SessionTreeEntry = {
      id,
      parentId: lastId,
      timestamp: new Date(baseMs + seq * 120).toISOString(),
      harnessMode: 'omo-dag',
      modelId: node.modelId ?? model.id,
      ...node
    };
    items.push(entry);
    lastId = id;
    return entry;
  };

  const initialDag = planFrontierDag(profile, model);
  const wave1Done: DagNodeState[] = cloneDagNodes(initialDag).map((node) => {
    if (node.id === 'dag-explore' || node.id === 'dag-quick') {
      return {
        ...node,
        status: 'completed',
        residency: 'persisted_only',
        durationMs: node.id === 'dag-explore' ? 420 : 260,
        summary: node.id === 'dag-explore' ? '完成跨包拓扑与风险锚点扫描' : '提取核心类型约束与验收标准'
      };
    }
    return node.id === 'dag-deep-low' ? { ...node, status: 'running', residency: 'resident' } : node;
  });

  const escalatedDag = escalateDagNode(
    wave1Done,
    'dag-deep-low',
    'deep-high',
    '检测到跨模块状态契约耦合边界，升级至前沿架构推理节点收敛接口',
    model.id
  );
  const finalDag = advanceDagFrontier(
    cloneDagNodes(escalatedDag).map((node) =>
      node.status === 'escalated'
        ? node
        : { ...node, status: 'completed', residency: 'persisted_only', durationMs: node.durationMs ?? 680 }
    )
  );

  push({
    kind: 'system_delta',
    title: 'Frontier 拓扑 DAG 调度器初始化',
    systemDelta: {
      sectionsChanged: { dag_scheduler: `plane=${decision.executionPlane}; max_resident=2` },
      toolsAdded: decision.activeTools,
      toolsRemoved: [],
      cachePrefixPreserved: true
    },
    content: '启用按能力分级的并发前沿 DAG 编排，已完成节点自动降级为 persisted_only 释放内存。',
    tokenEstimate: 190
  });
  push({ kind: 'user', title: '复杂编排任务输入', content: prompt, tokenEstimate: 150 });
  push({
    kind: 'tool_result',
    title: 'Wave 1 并行前沿完成 (explore + quick)',
    toolName: 'dag_plan',
    toolStatus: 'completed',
    dagSnapshot: wave1Done,
    content: '并行完成 explore 与 quick 发现节点，解锁 deep-low 实现节点进入驻留池。',
    tokenEstimate: 260
  });
  push({
    kind: 'mode_handoff',
    title: '架构边界动态升级 (ESCALATE: deep-high)',
    dagSnapshot: escalatedDag,
    content: 'deep-low 节点识别到跨包契约边界，发出 `ESCALATE: deep-high` 信号并无缝移交高阶模型接管。',
    tokenEstimate: 240
  });
  push({
    kind: 'tool_result',
    title: 'deep-high 跨模块重构落地 (edit)',
    toolName: 'edit',
    toolStatus: 'completed',
    diffStat: {
      additions: 5,
      deletions: 2,
      patch: [
        '@@ -24,5 +24,8 @@ export function commitWaveBoundary(node: DagNodeState, cache: WaveCache) {',
        '   const cached = cache.lookup(node.id);',
        '-  if (cached) return cached.snapshot;',
        '-  return executeWorker(node);',
        '+  if (cached && cached.remainingTtlMs() > 5_000) {',
        '+    return { ...cached.snapshot, residency: "persisted_only" };',
        '+  }',
        '+  const next = executeWorker(node);',
        '+  return { ...next, residency: "persisted_only" };',
        ' }'
      ].join('\n')
    },
    content: '已完成跨模块无副作用边界收敛并释放中间工作节点驻留态。',
    tokenEstimate: 230
  });
  push({ kind: 'tool_call', title: '执行全链路构建与单测门禁 (bash)', toolName: 'bash', toolInput: { command: 'npm run verify' }, toolStatus: 'completed', tokenEstimate: 95 });
  push({ kind: 'tool_result', title: '全量验证通过', toolName: 'bash', toolStatus: 'completed', content: 'PASS check:lines + typecheck + vitest (exitCode=0)', tokenEstimate: 135 });

  const hasFinancialFence =
    profile.sideEffectRisk === 'critical_financial' || decision.enabledGuards.includes('financial-checkout-fence');
  if (hasFinancialFence) {
    push({
      kind: 'approval_gate',
      title: 'StrongBox EC P-256 逐次硬件签名与收银台硬围栏',
      toolName: 'strongbox_approval_gate',
      toolStatus: 'blocked',
      content: '已触发 financial-checkout-fence：检测到下单/收银台/支付动作，自动点击已硬阻断并移交物理主屏由机主亲自完成 StrongBox 签名。',
      tokenEstimate: 96
    });
  }

  const reply = '已完成多阶段 DAG 编排与架构升级收敛，全量测试通过。';
  push({
    kind: 'assistant',
    title: 'Frontier DAG 终审汇总',
    thinking: [
      'DAG 拓扑审计：Wave 1 并行节点与 ESCALATE: deep-high 接管节点均已降级为 persisted_only 释放内存。',
      'KV-Cache 与完结门禁：静态前缀保持命中，跨包 edit 后已通过 npm run verify (exitCode=0)。',
      hasFinancialFence
        ? 'StrongBox 硬件围栏：收银台支付流转已硬阻断并移交物理主屏签名。'
        : 'Claim-Receipt 终审通过，输出可复核拓扑执行摘要。'
    ].join('\n'),
    content: reply,
    dagSnapshot: finalDag,
    receiptCheck: verifyClaimReceipt(reply, items),
    tokenEstimate: 220
  });
  return items;
}
