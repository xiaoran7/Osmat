import type {
  ExecutionPlane,
  GuardrailId,
  HarnessDecision,
  HarnessMode,
  ModelCapabilityTier,
  ModelDescriptor,
  OsmatDiyProfile,
  ReasoningEffort,
  ResolvedHarnessMode,
  TaskProfile
} from '@osmat/protocol';

export const PI_CORE_TOOLS = ['read_file', 'write_file', 'edit_file', 'exec_shell'] as const;
export const PI_STRONG_CORE_TOOLS = [...PI_CORE_TOOLS, 'memory_manage', 'context_checkpoint', 'tool_search'] as const;

export const MOBILE_DEFERRED_TOOLS = [
  'mobile_media_transport',
  'mobile_assist_query',
  'mobile_vscreen_batch',
  'mobile_strongbox_sign',
  'termux_exec'
] as const;

export const PLUGIN_RELAY_TOOLS: Record<string, string[]> = {
  magpie: ['magpie_models', 'magpie_route_probe'],
  agenthub: ['agenthub_workstations', 'agenthub_delegate_run'],
  hermes: ['hermes_notify', 'hermes_schedule_watch']
};

const MOBILE_INTENT_RE =
  /(?:切歌|音乐|下一首|上一首|暂停|播放|搜歌|点播|学习通|慕课|刷课|网课|比价|淘宝|京东|拼多多|加购|购物车|下单|付款|收银台|手机控屏|后台副屏|副屏|无障碍|\b(?:termux|shizuku|strongbox|virtualdisplay|mediasession|deeplink)\b)/i;

const ANDROID_UI_ACTION_RE = /(?:打开应用|点开|滑动|点击屏幕|静音检测|通知栏|音量)/i;

const FINANCIAL_RISK_RE =
  /(?:付款|支付|下单|结账|收银台|转账|扣款|打款|立即购买|\b(?:checkout|pay|payment|purchase)\b)/i;

const HIGH_RISK_RE =
  /(?:删除|清空|卸载|重置|格式化|部署|上线|强推|提权|生产环境|\b(?:rm\s+-rf|drop\s+table|force\s+push|deploy|production|shizuku|strongbox)\b)/i;

const REVERSIBLE_MUTATION_RE =
  /(?:修改|编辑|重构|写入|新增|创建|提交|加购|切歌|下一首|上一首|暂停|播放|刷课|编译|修复|优化|实现|生成|\b(?:fix|edit|write|refactor|commit|update|create|implement|patch)\b)/i;

const REPO_OR_SHELL_RE =
  /(?:重构|代码|源码|仓库|编译|测试|单测|架构|多模块|部署|构建|打包|终端|脚本|类型检查|\b(?:git|dag|bash|shell|npm|pnpm|tsc|vitest|pytest|refactor|compile|build|test|repo|monorepo|deploy|commit|branch)\b)/i;

const VISUAL_INPUT_RE =
  /(?:截图|图片|图像|视觉|看图|界面截图|屏幕画面|设计稿|照片|\b(?:screenshot|image|vision|multimodal|ocr)\b|\.(?:png|jpe?g|webp|gif)\b)/i;

const COMPLEX_SCOPE_RE =
  /(?:架构|多模块|全栈|跨端|多平台|并行|编排|端到端|全量重构|系统设计|迁移|\b(?:dag|multi-module|multi-step|architecture|orchestrat\w*|parallel|migration|end-to-end|full-stack)\b)/i;

const MODERATE_SCOPE_RE =
  /(?:重构|修复|测试|单测|编译|刷课|学习通|慕课|比价|加购|排查|诊断|优化|实现|编写|验证|\b(?:refactor|debug|implement|verify|diagnose|compare)\b)/i;

const ACTION_SIGNAL_BUCKETS: readonly RegExp[] = [
  /(?:读取|查看|分析|排查|搜索|\b(?:read|analyze|inspect|search)\b)/i,
  /(?:重构|修改|编辑|实现|编写|\b(?:refactor|edit|write|implement|fix)\b)/i,
  /(?:测试|编译|验证|构建|\b(?:test|build|verify|check|compile)\b)/i,
  /(?:部署|提交|上线|\b(?:deploy|commit|release)\b)/i,
  /(?:比价|淘宝|京东|拼多多)/i,
  /(?:加购|下单|付款|支付|\b(?:checkout|pay)\b)/i
];

const SHOPPING_PAIR_SEQUENCES: ReadonlyArray<readonly [string, string]> = [
  ['淘宝', '京东'],
  ['京东', '淘宝'],
  ['淘宝', '拼多多'],
  ['多平台', '比价'],
  ['比价', '加购']
];

const PLUGIN_RELAY_ENTRIES = Object.entries(PLUGIN_RELAY_TOOLS);

/**
 * Strictly O(N) replacement for `/(?:淘宝.*京东|京东.*淘宝|淘宝.*拼多多|多平台.*比价|比价.*加购)/i`
 * preserving `.`'s same-line (non-newline) semantics without quadratic backtracking.
 */
function hasMultiPlatformShoppingPair(text: string): boolean {
  const hasNewline = text.indexOf('\n') !== -1 || text.indexOf('\r') !== -1;
  if (!hasNewline) {
    for (let i = 0; i < SHOPPING_PAIR_SEQUENCES.length; i += 1) {
      const [first, second] = SHOPPING_PAIR_SEQUENCES[i]!;
      const idx = text.indexOf(first);
      if (idx !== -1 && text.indexOf(second, idx + first.length) !== -1) return true;
    }
    return false;
  }
  const lines = text.split(/\r?\n/);
  for (let l = 0; l < lines.length; l += 1) {
    const line = lines[l]!;
    for (let i = 0; i < SHOPPING_PAIR_SEQUENCES.length; i += 1) {
      const [first, second] = SHOPPING_PAIR_SEQUENCES[i]!;
      const idx = line.indexOf(first);
      if (idx !== -1 && line.indexOf(second, idx + first.length) !== -1) return true;
    }
  }
  return false;
}

function countDistinctActionSignals(prompt: string, earlyStopAt = 6): number {
  let hits = 0;
  for (let i = 0; i < ACTION_SIGNAL_BUCKETS.length; i += 1) {
    if (ACTION_SIGNAL_BUCKETS[i]!.test(prompt)) {
      hits += 1;
      if (hits >= earlyStopAt) return hits;
    }
  }
  return hits;
}

/**
 * Analyzes user prompt and target surface to build a structured TaskProfile
 * for Adaptive Harness routing.
 */
export function analyzeTaskPrompt(
  prompt: string,
  targetSurface: 'desktop' | 'android' | 'web' = 'desktop'
): TaskProfile {
  const normalized = prompt.trim();

  const requiresMobileActuation =
    MOBILE_INTENT_RE.test(normalized) ||
    (targetSurface === 'android' && ANDROID_UI_ACTION_RE.test(normalized));

  const requiresRepoOrShell = REPO_OR_SHELL_RE.test(normalized);
  const hasVisualInput = VISUAL_INPUT_RE.test(normalized);

  let sideEffectRisk: TaskProfile['sideEffectRisk'] = 'readonly';
  if (FINANCIAL_RISK_RE.test(normalized)) {
    sideEffectRisk = 'critical_financial';
  } else if (HIGH_RISK_RE.test(normalized)) {
    sideEffectRisk = 'high';
  } else if (REVERSIBLE_MUTATION_RE.test(normalized) || requiresMobileActuation) {
    sideEffectRisk = 'reversible';
  }

  let estimatedComplexity: TaskProfile['estimatedComplexity'] = 'simple';
  const distinctActionCount = countDistinctActionSignals(normalized, 3);
  if (
    normalized.length >= 240 ||
    (normalized.length >= 120 && distinctActionCount >= 2) ||
    (requiresMobileActuation && requiresRepoOrShell) ||
    COMPLEX_SCOPE_RE.test(normalized) ||
    hasMultiPlatformShoppingPair(normalized)
  ) {
    estimatedComplexity = 'complex';
  } else {
    const signalCount = distinctActionCount;
    if (signalCount >= 3) {
      estimatedComplexity = 'complex';
    } else if (
      normalized.length >= 42 ||
      sideEffectRisk === 'critical_financial' ||
      sideEffectRisk === 'high' ||
      signalCount >= 2 ||
      MODERATE_SCOPE_RE.test(normalized)
    ) {
      estimatedComplexity = 'moderate';
    }
  }

  return {
    prompt,
    targetSurface,
    estimatedComplexity,
    sideEffectRisk,
    requiresMobileActuation,
    requiresRepoOrShell,
    hasVisualInput
  };
}

export function resolveEffectiveModelTier(
  model: ModelDescriptor,
  diy: OsmatDiyProfile
): ModelCapabilityTier {
  return diy.tierOverrides[model.id] ?? model.tier;
}

function resolveExecutionPlane(
  profile: TaskProfile,
  diy: OsmatDiyProfile
): { plane: ExecutionPlane; reason: string } {
  if (diy.defaultExecutionPlane !== 'hybrid-auto') {
    return {
      plane: diy.defaultExecutionPlane,
      reason: `使用 DIY 固定执行平面 ${diy.defaultExecutionPlane}。`
    };
  }

  if (profile.targetSurface === 'android' && profile.requiresMobileActuation && !profile.requiresRepoOrShell) {
    return {
      plane: 'phone-direct-api',
      reason: '检测到本地移动端控屏/媒体/购物意图且无需重型仓库环境，路由至手机直连 API 平面。'
    };
  }

  const hasAgentHub = diy.enabledPlugins.some((id) => id.toLowerCase().includes('agenthub'));

  if (
    profile.targetSurface === 'android' &&
    (profile.requiresRepoOrShell || profile.estimatedComplexity === 'complex')
  ) {
    const plane: ExecutionPlane = hasAgentHub ? 'workstation-remote' : 'cloud-hub';
    return {
      plane,
      reason: `Android 端发起重型仓库/复杂编排任务，自动卸载至 ${plane} 执行。`
    };
  }

  if (profile.requiresMobileActuation && profile.requiresRepoOrShell) {
    const plane: ExecutionPlane = hasAgentHub ? 'workstation-remote' : 'cloud-hub';
    return {
      plane,
      reason: `跨端混合任务（仓库 + 移动设备协同），主控编排置于 ${plane}。`
    };
  }

  if (profile.targetSurface === 'android') {
    return { plane: 'phone-direct-api', reason: 'Android 轻量会话默认走手机直连平面。' };
  }
  if (profile.targetSurface === 'desktop') {
    return { plane: 'workstation-remote', reason: '桌面端默认就近绑定工作站执行平面。' };
  }
  return { plane: 'cloud-hub', reason: 'Web 自建站点默认路由至云端 Hub 执行平面。' };
}

function selectRecommendedEffort(
  model: ModelDescriptor,
  resolvedMode: ResolvedHarnessMode,
  profile: TaskProfile,
  tier: ModelCapabilityTier
): ReasoningEffort {
  if (!model.reasoning || model.supportedEfforts.length === 0) {
    return 'none';
  }

  const preferenceOrder: ReasoningEffort[] =
    resolvedMode === 'omo-dag' || profile.estimatedComplexity === 'complex'
      ? ['high', 'xhigh', 'medium', 'low', 'none']
      : resolvedMode === 'omo-guarded' || tier === 'fast_weak'
        ? ['low', 'medium', 'none', 'high']
        : profile.estimatedComplexity === 'moderate'
          ? ['medium', 'high', 'low', 'none']
          : ['low', 'medium', 'none', 'high'];

  for (const candidate of preferenceOrder) {
    if (model.supportedEfforts.includes(candidate)) {
      return candidate;
    }
  }
  return model.supportedEfforts[0] ?? 'none';
}

export function resolveEscalatedEffort(
  model: ModelDescriptor,
  currentEffort: ReasoningEffort,
  resolvedMode: ResolvedHarnessMode,
): ReasoningEffort {
  if (!model.reasoning || model.supportedEfforts.length === 0) {
    return 'none';
  }
  if (currentEffort !== 'none' && model.supportedEfforts.includes(currentEffort)) {
    return currentEffort;
  }
  const preferenceOrder: ReasoningEffort[] =
    resolvedMode === 'omo-dag'
      ? ['high', 'xhigh', 'max', 'medium', 'low', 'minimal', 'none']
      : resolvedMode === 'omo-guarded'
        ? ['low', 'medium', 'high', 'minimal', 'none']
        : ['medium', 'high', 'low', 'xhigh', 'minimal', 'none'];
  for (const candidate of preferenceOrder) {
    if (model.supportedEfforts.includes(candidate)) {
      return candidate;
    }
  }
  return model.supportedEfforts.find((effort) => effort !== 'none') ?? model.supportedEfforts[0] ?? 'none';
}

function collectDeferredPluginTools(diy: OsmatDiyProfile): string[] {
  const seen = new Set<string>();
  const tools: string[] = [];
  for (const pluginId of diy.enabledPlugins) {
    const normalized = pluginId.toLowerCase();
    for (let e = 0; e < PLUGIN_RELAY_ENTRIES.length; e += 1) {
      const [key, list] = PLUGIN_RELAY_ENTRIES[e]!;
      if (normalized.includes(key)) {
        for (let t = 0; t < list.length; t += 1) {
          const tool = list[t]!;
          if (!seen.has(tool)) {
            seen.add(tool);
            tools.push(tool);
          }
        }
      }
    }
  }
  return tools;
}

function pushUniqueGuard(target: GuardrailId[], guard: GuardrailId): void {
  if (!target.includes(guard)) {
    target.push(guard);
  }
}

/**
 * Reconciles the `multimodal-context-firewall` guard on an existing `HarnessDecision`
 * whenever the active execution model changes (e.g. delegated subagents or Wave 2
 * OMO-DAG transitions), preserving all other decision fields and `diy.forcedGuards`.
 */
export function reconcileDecisionForModel(
  decision: HarnessDecision,
  model: ModelDescriptor,
  diy?: Pick<OsmatDiyProfile, 'forcedGuards'>,
): HarnessDecision {
  if (!decision?.enabledGuards) return decision;
  const forced = Boolean(diy?.forcedGuards?.includes('multimodal-context-firewall'));
  const inputModalities = model?.modalities?.input;
  const needsFirewall =
    forced || (Array.isArray(inputModalities) && !model.modalitiesUnknown && !inputModalities.includes('image'));
  const hasFirewall = decision.enabledGuards.includes('multimodal-context-firewall');
  if (needsFirewall === hasFirewall) return decision;
  const enabledGuards: GuardrailId[] = needsFirewall
    ? [...decision.enabledGuards, 'multimodal-context-firewall']
    : decision.enabledGuards.filter((g) => g !== 'multimodal-context-firewall');
  return { ...decision, enabledGuards };
}

/**
 * Adaptive Harness Router: maps (ModelCapabilityTier x TaskProfile x OsmatDiyProfile)
 * into a concrete HarnessDecision with safety fences, tool sets, and cache strategy.
 */
export function routeTaskAndModel(
  model: ModelDescriptor,
  profile: TaskProfile,
  diy: OsmatDiyProfile,
  requestedMode?: HarnessMode
): HarnessDecision {
  const effectiveRequested: HarnessMode = requestedMode ?? diy.defaultHarnessMode ?? 'auto';
  const effectiveTier = resolveEffectiveModelTier(model, diy);
  const rationale: string[] = [];

  const resolvedMode: ResolvedHarnessMode = effectiveRequested === 'auto' ? 'pi-sovereign' : effectiveRequested;
  rationale.push(effectiveRequested === 'auto'
    ? '默认由模型选择工具和执行步骤。'
    : `使用指定模式 ${effectiveRequested}。`);

  const { plane: executionPlane, reason: planeReason } = resolveExecutionPlane(profile, diy);
  rationale.push(planeReason);

  const enabledGuards: GuardrailId[] = [];

  if (resolvedMode === 'omo-guarded') {
    if (effectiveTier !== 'fast_weak' || diy.enableHashlineOnWeakModels !== false) {
      pushUniqueGuard(enabledGuards, 'hashline-anchor-edit');
    }
    pushUniqueGuard(enabledGuards, 'read-before-write-lock');
    pushUniqueGuard(enabledGuards, 'repeat-call-circuit-breaker');
    pushUniqueGuard(enabledGuards, 'no-sleep-polling-guard');
    pushUniqueGuard(enabledGuards, 'boulder-todo-continuation');
    pushUniqueGuard(enabledGuards, 'announced-step-continuation');
    pushUniqueGuard(enabledGuards, 'claim-receipt-verifier');
    pushUniqueGuard(enabledGuards, 'truncated-tool-reject');
  } else if (resolvedMode === 'omo-dag') {
    pushUniqueGuard(enabledGuards, 'claim-receipt-verifier');
    pushUniqueGuard(enabledGuards, 'boulder-todo-continuation');
    pushUniqueGuard(enabledGuards, 'announced-step-continuation');
    pushUniqueGuard(enabledGuards, 'repeat-call-circuit-breaker');
    pushUniqueGuard(enabledGuards, 'truncated-tool-reject');
    if (effectiveTier === 'fast_weak' && diy.enableHashlineOnWeakModels) {
      pushUniqueGuard(enabledGuards, 'hashline-anchor-edit');
      pushUniqueGuard(enabledGuards, 'read-before-write-lock');
    }
  }

  if (!model.modalitiesUnknown && !model.modalities.input.includes('image')) {
    pushUniqueGuard(enabledGuards, 'multimodal-context-firewall');
    rationale.push('当前模型不支持原生图像输入，已开启多模态上下文防火墙剥离图像载荷。');
  }

  if (profile.sideEffectRisk === 'critical_financial') {
    pushUniqueGuard(enabledGuards, 'financial-checkout-fence');
    rationale.push('检测到支付/下单高危意图，强制挂载收银台硬围栏与 StrongBox 逐次签名门禁。');
  }

  for (const forced of diy.forcedGuards) {
    pushUniqueGuard(enabledGuards, forced);
  }

  const hashlineEnabled = enabledGuards.includes('hashline-anchor-edit');
  const selfCompactionEnabled =
    resolvedMode === 'pi-sovereign'
      ? Boolean(diy.enableModelSelfCompaction)
      : resolvedMode === 'omo-dag' && effectiveTier !== 'fast_weak'
        ? Boolean(diy.enableModelSelfCompaction)
        : false;

  const pluginDeferred = collectDeferredPluginTools(diy);
  const allDeferred = [...MOBILE_DEFERRED_TOOLS, ...pluginDeferred];

  let activeTools: string[];
  let deferredTools: string[];

  if (resolvedMode === 'pi-sovereign') {
    activeTools = PI_STRONG_CORE_TOOLS.filter(name => selfCompactionEnabled || name !== 'context_checkpoint');
    deferredTools = [...allDeferred, 'delete_file', 'glob_files', 'grep_search', 'web_fetch',
      'web_search', 'codemode', 'delegate_subagent', 'desktop_inspect', 'desktop_act'];
  } else if (resolvedMode === 'omo-guarded') {
    activeTools = [
      'read',
      hashlineEnabled ? 'hashline_edit' : 'edit',
      'write',
      'bash',
      'boulder_todo',
      'verify_receipt',
      'read_file',
      'edit_file',
      'write_file',
      'delete_file',
      'glob_files',
      'grep_search',
      'exec_shell',
      'todo_write',
      'web_fetch',
      'web_search',
      'desktop_inspect',
      'desktop_act',
      ...(profile.requiresMobileActuation ? ['mobile_vscreen_batch'] : [])
    ];
    deferredTools = allDeferred.filter((t) => !activeTools.includes(t));
  } else {
    activeTools = [
      'dag_plan',
      'delegate_worker',
      'escalate_category',
      ...PI_CORE_TOOLS,
      'verify_receipt',
      'delegate_subagent',
      'delete_file',
      'glob_files',
      'grep_search',
      'todo_write',
      'web_fetch',
      'web_search',
      'codemode',
      'desktop_inspect',
      'desktop_act',
      ...(profile.sideEffectRisk === 'critical_financial' ? ['strongbox_approval_gate'] : [])
    ];
    deferredTools = allDeferred;
  }

  const cacheStrategy: HarnessDecision['cacheStrategy'] =
    resolvedMode === 'pi-sovereign'
      ? 'transcript-incremental-system'
      : model.preferredWireApi === 'anthropic-messages'
        ? 'provider-ephemeral'
        : 'transcript-incremental-system';

  const recommendedEffort = selectRecommendedEffort(model, resolvedMode, profile, effectiveTier);

  return {
    requestedMode: effectiveRequested,
    resolvedMode,
    executionPlane,
    recommendedEffort,
    activeTools,
    deferredTools,
    enabledGuards,
    selfCompactionEnabled,
    hashlineEnabled,
    rationale,
    cacheStrategy
  };
}
