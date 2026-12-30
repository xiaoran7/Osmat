import {
  normalizeGenerationParams,
  type ModelDescriptor,
  type ModelGenerationParams,
  type ReasoningEffort,
  type WireProtocol,
  type WireTurnRequest,
} from '@osmat/protocol';
import {
  isOpenAiReasoningModel,
  resolveThinkingBudgetTokens,
  supportsAnthropicExtendedThinking,
} from './wire-protocol-helpers.js';

/**
 * Isomorphic wire generation parameter resolution and reasoning-model guards.
 * Zero `node:*` or DOM imports for identical phone-direct-api and cloud-hub execution.
 * @author Tanner
 */

export type SamplingLockReason = 'anthropic_thinking' | 'openai_reasoning';

export interface SamplingLockStatus {
  locked: boolean;
  reason?: SamplingLockReason;
}

export function isSamplingLockedForModel(
  model: Pick<ModelDescriptor, 'id' | 'reasoning' | 'supportedEfforts'> | undefined,
  effort?: ReasoningEffort | '',
  protocol?: WireProtocol,
): SamplingLockStatus {
  if (!model) return { locked: false };
  if (isOpenAiReasoningModel(model.id)) {
    return { locked: true, reason: 'openai_reasoning' };
  }
  const isAnthropic =
    protocol === 'anthropic-messages' ||
    (!protocol && /(?:^|\/)claude/i.test(model.id));
  if (
    isAnthropic &&
    model.reasoning &&
    effort &&
    effort !== 'none' &&
    model.supportedEfforts.includes(effort) &&
    supportsAnthropicExtendedThinking(model.id) &&
    resolveThinkingBudgetTokens(effort, 'anthropic-messages') > 0
  ) {
    return { locked: true, reason: 'anthropic_thinking' };
  }
  return { locked: false };
}

export function resolveWireGenerationParams(request: WireTurnRequest): ModelGenerationParams {
  const fromGroup = normalizeGenerationParams(request.generationParams);
  const fromTop = normalizeGenerationParams({
    temperature: request.temperature,
    topP: request.topP,
    maxOutputTokens: request.maxOutputTokens,
  });
  return {
    ...(fromGroup?.temperature !== undefined
      ? { temperature: fromGroup.temperature }
      : fromTop?.temperature !== undefined
        ? { temperature: fromTop.temperature }
        : {}),
    ...(fromGroup?.topP !== undefined
      ? { topP: fromGroup.topP }
      : fromTop?.topP !== undefined
        ? { topP: fromTop.topP }
        : {}),
    ...(fromGroup?.maxOutputTokens !== undefined
      ? { maxOutputTokens: fromGroup.maxOutputTokens }
      : fromTop?.maxOutputTokens !== undefined
        ? { maxOutputTokens: fromTop.maxOutputTokens }
        : {}),
  };
}

function clampMaxOutputTokens(
  requested: number | undefined,
  modelMaxOut: number | undefined,
): number | undefined {
  if (requested === undefined || requested <= 0) return undefined;
  if (modelMaxOut !== undefined && modelMaxOut > 0) {
    return Math.min(requested, modelMaxOut);
  }
  return requested;
}

export function resolveAnthropicGenerationFields(
  request: WireTurnRequest,
  opts: { enableThinking: boolean; budgetTokens: number },
): {
  max_tokens: number;
  enableThinking: boolean;
  budgetTokens: number;
  temperature?: number;
  top_p?: number;
} {
  const params = resolveWireGenerationParams(request);
  const modelMaxOut =
    request.model.maxOutputTokens && request.model.maxOutputTokens > 0
      ? request.model.maxOutputTokens
      : 64_000;
  const requestedMax =
    params.maxOutputTokens !== undefined
      ? params.maxOutputTokens
      : Math.min(modelMaxOut, 8192);
  let enableThinking = opts.enableThinking;
  let budgetTokens = opts.budgetTokens;
  let safeMaxTokens = Math.min(requestedMax, modelMaxOut);
  if (enableThinking) {
    safeMaxTokens = Math.min(Math.max(safeMaxTokens, budgetTokens + 4096), modelMaxOut);
    if (safeMaxTokens <= 1024) {
      enableThinking = false;
    } else if (budgetTokens >= safeMaxTokens) {
      budgetTokens = Math.max(1024, safeMaxTokens - 1024);
    }
  }
  const clampedTemp =
    !enableThinking && params.temperature !== undefined
      ? Math.min(1, Math.max(0, params.temperature))
      : undefined;
  return {
    max_tokens: safeMaxTokens,
    enableThinking,
    budgetTokens,
    ...(clampedTemp !== undefined ? { temperature: clampedTemp } : {}),
    ...(!enableThinking && clampedTemp === undefined && params.topP !== undefined ? { top_p: params.topP } : {}),
  };
}

export function resolveOpenAiResponsesGenerationFields(
  request: WireTurnRequest,
): {
  max_output_tokens?: number;
  temperature?: number;
  top_p?: number;
} {
  const params = resolveWireGenerationParams(request);
  const modelMaxOut =
    request.model.maxOutputTokens && request.model.maxOutputTokens > 0
      ? request.model.maxOutputTokens
      : undefined;
  const maxOut = clampMaxOutputTokens(params.maxOutputTokens, modelMaxOut);
  const isReasoning = isOpenAiReasoningModel(request.model.id);
  return {
    ...(maxOut !== undefined ? { max_output_tokens: maxOut } : {}),
    ...(!isReasoning && params.temperature !== undefined ? { temperature: params.temperature } : {}),
    ...(!isReasoning && params.topP !== undefined ? { top_p: params.topP } : {}),
  };
}

export function resolveOpenAiCompletionsGenerationFields(
  request: WireTurnRequest,
): {
  max_completion_tokens?: number;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
} {
  const params = resolveWireGenerationParams(request);
  const modelMaxOut =
    request.model.maxOutputTokens && request.model.maxOutputTokens > 0
      ? request.model.maxOutputTokens
      : undefined;
  const maxOut = clampMaxOutputTokens(params.maxOutputTokens, modelMaxOut);
  const isReasoning = isOpenAiReasoningModel(request.model.id);
  return {
    ...(maxOut !== undefined
      ? isReasoning
        ? { max_completion_tokens: maxOut }
        : { max_tokens: maxOut }
      : {}),
    ...(!isReasoning && params.temperature !== undefined ? { temperature: params.temperature } : {}),
    ...(!isReasoning && params.topP !== undefined ? { top_p: params.topP } : {}),
  };
}

const GEMINI_2_5_FLASH_MAX_THINKING_BUDGET = 24_576;

function isGemini25FlashModel(modelId: string): boolean {
  return /(?:^|\/)gemini-2\.5-flash(?:$|[-._])/i.test(modelId.trim());
}

export function resolveGeminiGenerationConfig(
  request: WireTurnRequest,
  opts: { thinkingBudget: number },
): Record<string, unknown> {
  const params = resolveWireGenerationParams(request);
  const generationConfig: Record<string, unknown> = {};
  const modelMaxOut =
    request.model.maxOutputTokens && request.model.maxOutputTokens > 0
      ? request.model.maxOutputTokens
      : undefined;
  const effectiveThinkingBudget =
    opts.thinkingBudget > 0 && isGemini25FlashModel(request.model.id)
      ? Math.min(opts.thinkingBudget, GEMINI_2_5_FLASH_MAX_THINKING_BUDGET)
      : opts.thinkingBudget;
  if (effectiveThinkingBudget > 0) {
    const requestedMax = params.maxOutputTokens ?? 4096;
    let maxOutputTokens = Math.max(requestedMax, effectiveThinkingBudget + 4096);
    if (modelMaxOut !== undefined) maxOutputTokens = Math.min(maxOutputTokens, modelMaxOut);
    generationConfig.maxOutputTokens = maxOutputTokens;
    if (maxOutputTokens > 1024) {
      const cappedBudget =
        effectiveThinkingBudget >= maxOutputTokens
          ? Math.max(512, maxOutputTokens - 1024)
          : effectiveThinkingBudget;
      generationConfig.thinkingConfig = { includeThoughts: true, thinkingBudget: cappedBudget };
    }
  } else {
    const maxOut = clampMaxOutputTokens(params.maxOutputTokens, modelMaxOut);
    if (maxOut !== undefined) generationConfig.maxOutputTokens = maxOut;
  }
  if (params.temperature !== undefined) generationConfig.temperature = params.temperature;
  if (params.topP !== undefined) generationConfig.topP = params.topP;
  return generationConfig;
}
