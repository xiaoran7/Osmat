/**
 * Shared compact capability filter chips, row capability badges, and isolated pin toggle
 * for `ComposerModelList` and `MultiModelTargetPicker` (`ModelCatalogControls.tsx`).
 * Author: Tanner
 */
import type { ModelDescriptor } from '@osmat/protocol';
import {
  getCapabilityTagLabel,
  getModelCapabilityMeta,
  type ModelCapabilityTag,
} from '../lib/modelCatalogFilters';
import { IconCheck, IconPin } from './Icons';
import { ModelVendorIcon } from './ModelVendorIcon';

export interface ModelCapabilityFilterChipsProps {
  availableTags: readonly ModelCapabilityTag[];
  activeTags: readonly ModelCapabilityTag[];
  onToggleTag: (tag: ModelCapabilityTag) => void;
  isEn: boolean;
  disabled?: boolean;
  className?: string;
}

export function ModelCapabilityFilterChips({
  availableTags,
  activeTags,
  onToggleTag,
  isEn,
  disabled = false,
  className = '',
}: ModelCapabilityFilterChipsProps) {
  if (availableTags.length === 0) return null;
  const activeSet = new Set(activeTags);
  return (
    <div
      className={`model-cap-filter-row${className ? ` ${className}` : ''}`}
      role="group"
      aria-label={isEn ? 'Filter by capability' : '按能力筛选'}
    >
      {availableTags.map((tag) => {
        const active = activeSet.has(tag);
        return (
          <button
            key={tag}
            type="button"
            className={`model-cap-chip${active ? ' is-active' : ''}`}
            aria-pressed={active}
            disabled={disabled}
            onClick={() => onToggleTag(tag)}
          >
            {getCapabilityTagLabel(tag, isEn)}
          </button>
        );
      })}
    </div>
  );
}

export function ModelCapabilityBadges({
  model,
  isEn,
}: {
  model: ModelDescriptor;
  isEn: boolean;
}) {
  const { tags, contextLabel } = getModelCapabilityMeta(model);
  const badgeTags = tags.filter((tag) => tag !== 'longContext');
  if (badgeTags.length === 0 && !contextLabel) return null;
  return (
    <span className="model-cap-badges">
      {badgeTags.map((tag) => (
        <span key={tag} className={`model-cap-badge is-${tag}`}>
          {getCapabilityTagLabel(tag, isEn)}
        </span>
      ))}
      {contextLabel ? (
        <span className="model-cap-badge is-context tabular">{contextLabel}</span>
      ) : null}
    </span>
  );
}

export function ModelPinButton({
  modelId,
  displayName,
  pinned,
  isEn,
  disabled = false,
  onTogglePin,
}: {
  modelId: string;
  displayName: string;
  pinned: boolean;
  isEn: boolean;
  disabled?: boolean;
  onTogglePin: (modelId: string) => void;
}) {
  const ariaLabel = isEn ? `Pin ${displayName}` : `置顶 ${displayName}`;
  const tooltip = pinned
    ? (isEn ? `Unpin ${displayName}` : `取消置顶 ${displayName}`)
    : ariaLabel;
  return (
    <button
      type="button"
      className={`model-pin-btn${pinned ? ' is-pinned' : ''}`}
      aria-pressed={pinned}
      aria-label={ariaLabel}
      title={tooltip}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onTogglePin(modelId);
      }}
    >
      <IconPin size={12} />
    </button>
  );
}

export function ModelFilterEmptyState({
  message,
  isEn,
  onReset,
}: {
  message: string;
  isEn: boolean;
  onReset?: () => void;
}) {
  return (
    <div className="composer-ctx-empty model-filter-empty" role="status">
      <span>{message}</span>
      {onReset ? (
        <button
          type="button"
          className="model-filter-reset-btn"
          onClick={onReset}
        >
          {isEn ? 'Reset filters' : '重置筛选'}
        </button>
      ) : null}
    </div>
  );
}

export function renderComposerModelRow(params: {
  model: ModelDescriptor;
  selected: boolean;
  pinned: boolean;
  isEn: boolean;
  disabled: boolean;
  onSelect: () => void;
  onTogglePin?: (modelId: string) => void;
}) {
  const { model, selected, pinned, isEn, disabled, onSelect, onTogglePin } = params;
  return (
    <div key={model.id} className="composer-model-row">
      <button
        type="button"
        className="composer-tier-option"
        aria-pressed={selected}
        disabled={disabled}
        onClick={onSelect}
      >
        <span className="composer-tier-option-main is-model-row">
          <ModelVendorIcon modelId={model.id} provider={model.provider} displayName={model.displayName} size={16} />
          <span className="composer-model-row-text">
            <strong>{model.displayName}</strong>
            <ModelCapabilityBadges model={model} isEn={isEn} />
          </span>
        </span>
        {selected ? <IconCheck size={14} /> : null}
      </button>
      {onTogglePin ? (
        <ModelPinButton
          modelId={model.id}
          displayName={model.displayName}
          pinned={pinned}
          isEn={isEn}
          disabled={disabled}
          onTogglePin={onTogglePin}
        />
      ) : null}
    </div>
  );
}
