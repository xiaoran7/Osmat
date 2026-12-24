/**
 * Model capability tiers, execution planes, and routing descriptors.
 * Shared across phone-local direct API mode and cloud/workstation self-hosted hub.
 */

export type ModelCapabilityTier = 'frontier' | 'workhorse' | 'fast_weak';

export type WireProtocol =
  | 'anthropic-messages'
  | 'openai-responses'
  | 'openai-completions'
  | 'gemini-generate-content';

export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return REASONING_EFFORTS.some((effort) => effort === value);
}

export function readReasoningEfforts(model: {
  supportedReasoningEfforts?: unknown;
  supported_reasoning_levels?: unknown;
  supportedEfforts?: unknown;
}): string[] | undefined {
  const raw = model.supportedReasoningEfforts ?? model.supported_reasoning_levels ?? model.supportedEfforts;
  if (!Array.isArray(raw)) return undefined;
  const levels = new Set<string>();
  for (const option of raw) {
    const value = typeof option === 'string' ? option : option?.reasoningEffort ?? option?.effort;
    if (typeof value !== 'string') continue;
    const level = value.trim();
    if (level !== 'default' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(level)) levels.add(level);
  }
  return [...levels];
}

export function supportedReasoningEffort<Level extends string>(value: Level | '' | undefined, levels: readonly Level[] | undefined): Level | '' {
  return value && levels?.includes(value) ? value : '';
}

export type ExecutionPlane =
  | 'phone-direct-api'   // Native phone direct HTTPS SSE to Magpie / LLM API + on-device tools
  | 'cloud-hub'          // Self-hosted Osmat / Hermes cloud agent runtime
  | 'workstation-remote' // Delegated via AgentHub Remote v3 to Windows/Linux workstation
  | 'hybrid-auto';       // Routes local mobile tasks to phone, heavy repo/browser tasks to cloud/PC

export interface ModelPricePerMillion {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface ModelDescriptor {
  id: string;
  displayName: string;
  provider: string;
  tier: ModelCapabilityTier;
  tierScore: number;
  tierReasons: string[];
  contextWindow: number;
  maxOutputTokens: number;
  reasoning: boolean;
  supportedEfforts: ReasoningEffort[];
  modalities: {
    input: Array<'text' | 'image' | 'pdf' | 'audio'>;
    output: Array<'text' | 'image'>;
  };
  /** True when the upstream gateway omitted input modality metadata and Osmat fell back locally. */
  modalitiesUnknown?: boolean;
  /** True when the upstream gateway omitted context window metadata and Osmat fell back locally. */
  contextWindowUnknown?: boolean;
  /** True when the upstream gateway omitted max output token metadata and Osmat fell back locally. */
  maxOutputTokensUnknown?: boolean;
  /** True when the upstream gateway omitted reasoning capability metadata and Osmat fell back locally. */
  reasoningUnknown?: boolean;
  /** True when the upstream gateway omitted reasoning effort metadata and Osmat fell back locally. */
  supportedEffortsUnknown?: boolean;
  preferredWireApi: WireProtocol;
  isVirtualGroup?: boolean;
  price?: ModelPricePerMillion;
}

export interface TaskProfile {
  prompt: string;
  targetSurface: 'desktop' | 'android' | 'web';
  estimatedComplexity: 'simple' | 'moderate' | 'complex';
  sideEffectRisk: 'readonly' | 'reversible' | 'high' | 'critical_financial';
  requiresMobileActuation: boolean;
  requiresRepoOrShell: boolean;
  hasVisualInput: boolean;
}
