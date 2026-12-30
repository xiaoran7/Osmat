/**
 * Pure builder for CommandPaletteModal model & provider profile entries (`commandPaletteModelEntries.ts`).
 * Maps `store.models` and `store.settings.modelProfiles` into searchable `PaletteEntry` items
 * gated by `!isPlatformGateway && !hasActiveRemoteSession`, with bilingual keywords and no decorative subtitles or emoji.
 * Author: Tanner
 */
import type { ModelDescriptor } from '@osmat/protocol';
import type { PaletteEntry } from '../components/CommandPaletteAndCheckpoints';
import { getModelProviderPreset } from '../constants/modelProviderPresets';
import { filterAndPartitionModels, getModelCapabilityKeywords } from './modelCatalogFilters';
import type { ModelProviderProfile } from '../state/modelProviderProfiles';

export interface ModelPaletteLabels {
  modelEntryLabel: (displayName: string) => string;
  profileEntryLabel: (name: string) => string;
  currentBadge: string;
  profileBadge: string;
  pinnedBadge?: string;
}

export interface BuildModelPaletteEntriesParams {
  isPlatformGateway: boolean;
  hasActiveRemoteSession?: boolean;
  models: ReadonlyArray<ModelDescriptor>;
  selectedModelId: string;
  pinnedModelIds?: ReadonlyArray<string>;
  profiles?: ReadonlyArray<ModelProviderProfile>;
  activeProfileId?: string;
  labels: ModelPaletteLabels;
  onSelectModel: (modelId: string) => void;
  onSelectProfile: (profile: ModelProviderProfile) => void;
}

export function buildModelPaletteEntries({
  isPlatformGateway,
  hasActiveRemoteSession = false,
  models,
  selectedModelId,
  pinnedModelIds,
  profiles,
  activeProfileId,
  labels,
  onSelectModel,
  onSelectProfile,
}: BuildModelPaletteEntriesParams): PaletteEntry[] {
  if (isPlatformGateway || hasActiveRemoteSession) return [];

  const entries: PaletteEntry[] = [];
  const currentModelId = selectedModelId || models[0]?.id || '';
  const { pinned, ordered } = filterAndPartitionModels(models, { pinnedModelIds });
  const pinnedSet = new Set(pinned.map((model) => model.id));

  for (const model of ordered) {
    const displayName = model.displayName || model.id;
    const isCurrent = model.id === currentModelId;
    const isPinned = pinnedSet.has(model.id);
    const keywords = [
      displayName,
      model.id,
      model.provider,
      ...getModelCapabilityKeywords(model, isPinned),
      'model',
      'switch model',
      '模型',
      '切换模型',
    ]
      .filter(Boolean)
      .join(' ');
    entries.push({
      id: `model-${model.id}`,
      group: 'models',
      label: labels.modelEntryLabel(displayName),
      badge: isCurrent
        ? labels.currentBadge
        : isPinned && labels.pinnedBadge
          ? labels.pinnedBadge
          : (model.provider || undefined),
      keywords,
      run: () => onSelectModel(model.id),
    });
  }

  const savedProfiles = profiles ?? [];
  if (savedProfiles.length >= 2) {
    const currentProfileId = activeProfileId || savedProfiles[0]?.id || '';
    for (const profile of savedProfiles) {
      const preset = getModelProviderPreset(profile.presetId);
      const isActive = profile.id === currentProfileId;
      const keywords = [
        profile.name,
        profile.id,
        profile.presetId,
        preset.vendorIconKey,
        preset.nameEn,
        preset.nameZh,
        profile.defaultModelId,
        'provider',
        'profile',
        'model',
        '服务商',
        '配置',
        '模型',
        '切换',
      ]
        .filter(Boolean)
        .join(' ');
      entries.push({
        id: `model-profile-${profile.id}`,
        group: 'models',
        label: labels.profileEntryLabel(profile.name),
        badge: isActive ? labels.currentBadge : labels.profileBadge,
        keywords,
        run: () => onSelectProfile(profile),
      });
    }
  }

  return entries;
}
