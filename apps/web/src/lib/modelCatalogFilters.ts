/**
 * Shared model capability metadata, filtering, and pinned partitioning (`modelCatalogFilters.ts`).
 * Reads `ModelDescriptor` capability fields while honoring `*Unknown` fallback suppression.
 * Author: Tanner
 */
import type { ModelDescriptor } from '@osmat/protocol';

export type ModelCapabilityTag = 'reasoning' | 'vision' | 'pdf' | 'audio' | 'longContext';

export const MODEL_CAPABILITY_ORDER: readonly ModelCapabilityTag[] = [
  'reasoning',
  'vision',
  'pdf',
  'audio',
  'longContext',
];

export const LONG_CONTEXT_THRESHOLD = 200_000;

export interface ModelCapabilityMeta {
  tags: ModelCapabilityTag[];
  contextLabel: string | null;
}

export interface FilterAndPartitionModelsOptions {
  query?: string;
  activeTags?: readonly ModelCapabilityTag[];
  pinnedModelIds?: readonly string[];
}

export interface PartitionedModels {
  pinned: ModelDescriptor[];
  remaining: ModelDescriptor[];
  ordered: ModelDescriptor[];
}

const CAPABILITY_KEYWORDS: Record<ModelCapabilityTag, readonly string[]> = {
  reasoning: ['reasoning', 'think', 'thinking', 'cot', '推理', '思考'],
  vision: ['vision', 'image', 'multimodal', '视觉', '图像', '看图', '多模态'],
  pdf: ['pdf', 'document', '文档'],
  audio: ['audio', 'voice', 'speech', '音频', '语音'],
  longContext: ['long context', 'long-context', '长上下文', '大上下文'],
};

const PINNED_KEYWORDS: readonly string[] = ['pinned', 'favorite', 'star', '置顶', '常用', '收藏'];

export function formatContextWindowLabel(
  contextWindow?: number,
  contextWindowUnknown?: boolean,
): string | null {
  if (contextWindowUnknown || typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return null;
  }
  if (contextWindow >= 1_000_000) {
    const millions = contextWindow / 1_000_000;
    const rounded = Number.isInteger(millions) ? String(millions) : millions.toFixed(1).replace(/\.0$/, '');
    return `${rounded}M`;
  }
  if (contextWindow >= 1_000) {
    return `${Math.round(contextWindow / 1_000)}k`;
  }
  return String(Math.round(contextWindow));
}

export function getModelCapabilityMeta(model: ModelDescriptor): ModelCapabilityMeta {
  const tags: ModelCapabilityTag[] = [];
  if (!model.reasoningUnknown && model.reasoning === true) {
    tags.push('reasoning');
  }
  if (!model.modalitiesUnknown && Array.isArray(model.modalities?.input)) {
    const inputs = model.modalities.input;
    if (inputs.includes('image')) tags.push('vision');
    if (inputs.includes('pdf')) tags.push('pdf');
    if (inputs.includes('audio')) tags.push('audio');
  }
  const contextLabel = formatContextWindowLabel(model.contextWindow, model.contextWindowUnknown);
  if (
    !model.contextWindowUnknown
    && typeof model.contextWindow === 'number'
    && Number.isFinite(model.contextWindow)
    && model.contextWindow >= LONG_CONTEXT_THRESHOLD
  ) {
    tags.push('longContext');
  }
  return { tags, contextLabel };
}

export function getAvailableCapabilityTags(
  models: readonly ModelDescriptor[],
): ModelCapabilityTag[] {
  const present = new Set<ModelCapabilityTag>();
  for (const model of models) {
    const { tags } = getModelCapabilityMeta(model);
    for (const tag of tags) present.add(tag);
  }
  return MODEL_CAPABILITY_ORDER.filter((tag) => present.has(tag));
}

export function getCapabilityTagLabel(tag: ModelCapabilityTag, isEn: boolean): string {
  switch (tag) {
    case 'reasoning':
      return isEn ? 'Reasoning' : '推理';
    case 'vision':
      return isEn ? 'Vision' : '视觉';
    case 'pdf':
      return 'PDF';
    case 'audio':
      return isEn ? 'Audio' : '音频';
    case 'longContext':
      return isEn ? '200k+' : '长上下文';
  }
}

export function getModelCapabilityKeywords(
  model: ModelDescriptor,
  isPinned = false,
): string[] {
  const { tags, contextLabel } = getModelCapabilityMeta(model);
  const keywords: string[] = [];
  for (const tag of tags) {
    keywords.push(...CAPABILITY_KEYWORDS[tag]);
  }
  if (contextLabel) {
    keywords.push(contextLabel);
  }
  if (isPinned) {
    keywords.push(...PINNED_KEYWORDS);
  }
  return keywords;
}

export function filterAndPartitionModels(
  models: readonly ModelDescriptor[],
  options: FilterAndPartitionModelsOptions = {},
): PartitionedModels {
  const query = (options.query ?? '').trim().toLowerCase();
  const activeTags = options.activeTags ?? [];
  const pinnedOrder = new Map<string, number>();
  for (const rawId of options.pinnedModelIds ?? []) {
    const id = rawId.trim();
    if (id && !pinnedOrder.has(id)) {
      pinnedOrder.set(id, pinnedOrder.size);
    }
  }

  const pinnedEntries: Array<{ model: ModelDescriptor; order: number }> = [];
  const remaining: ModelDescriptor[] = [];

  for (const model of models) {
    const meta = getModelCapabilityMeta(model);
    if (activeTags.length > 0 && !activeTags.every((tag) => meta.tags.includes(tag))) {
      continue;
    }
    const pinIdx = pinnedOrder.get(model.id);
    const isPinned = pinIdx !== undefined;
    if (query) {
      const haystack = [
        model.displayName,
        model.id,
        model.provider ?? '',
        ...getModelCapabilityKeywords(model, isPinned),
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(query)) continue;
    }
    if (isPinned) {
      pinnedEntries.push({ model, order: pinIdx });
    } else {
      remaining.push(model);
    }
  }

  pinnedEntries.sort((a, b) => a.order - b.order);
  const pinned = pinnedEntries.map((entry) => entry.model);
  return {
    pinned,
    remaining,
    ordered: [...pinned, ...remaining],
  };
}
