/**
 * Osmat — Multi-Model Target Picker & Selected Targets Bar (`MultiModelTargetPicker.tsx`).
 * Allows picking 2–4 configured models in the composer for parallel comparison and merges
 * with `@model:` mentions in the prompt text. Uses viewport-clamped portal positioning.
 * Author: Tanner
 */
import { memo, useEffect, useId, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { ModelDescriptor } from '@osmat/protocol';
import { parseModelMentionsFromPrompt, stripModelMentionsFromPrompt } from '../lib/composerMentionProviders';
import { clearSubmittedComposerText } from '../lib/composerSubmitPreflight';
import {
  filterAndPartitionModels,
  getAvailableCapabilityTags,
  type ModelCapabilityTag,
} from '../lib/modelCatalogFilters';
import { runWithDocumentSubmitPreflight, type DocumentSubmitModelLike } from '../lib/documentSubmitPreflight';
import type { DocumentExtractFetchFn } from '../lib/documentAttachmentIntake';
import { triggerOsmatHaptic } from '../state/uiPreferences';
import type { OsmatProductStore } from '../types/product';
import { writeSessionDraft } from '../utils/experienceContinuity';
import { handleRovingSelectionKeyDown, resolveRovingTabIndex } from '../utils/useAccessibleOverlay';
import { useImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { useComposerPopoverStyle, useComposerPopoverFocus } from './ComposerModelPopover';
import { IconCheck, IconClose, IconLayers, IconSearch } from './Icons';
import {
  ModelCapabilityBadges,
  ModelCapabilityFilterChips,
  ModelFilterEmptyState,
  ModelPinButton,
} from './ModelCatalogControls';
import { ModelVendorIcon } from './ModelVendorIcon';

export const MIN_COMPARE_TARGETS = 2;
export const MAX_COMPARE_TARGETS = 4;

export function resolveEffectiveCompareTargets(
  pickerModelIds: readonly string[],
  composerText: string,
  models: ReadonlyArray<Pick<ModelDescriptor, 'id' | 'displayName'>>,
): { modelIds: string[]; mentionedModelIds: string[]; cleanedPrompt: string } {
  const { mentionedModelIds, cleanedPrompt } = parseModelMentionsFromPrompt(composerText, models);
  const validModelIds = models.length > 0 ? new Set(models.map((m) => m.id)) : null;
  const activePickerIds = validModelIds
    ? pickerModelIds.filter((id) => validModelIds.has(id.trim()))
    : pickerModelIds;
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const id of [...activePickerIds, ...mentionedModelIds]) {
    const clean = id.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    merged.push(clean);
    if (merged.length >= MAX_COMPARE_TARGETS) break;
  }
  return { modelIds: merged, mentionedModelIds, cleanedPrompt };
}

export function resolveLocalSubmissionTargets(params: {
  alreadyExpanded: boolean;
  rawText: string;
  pickerModelIds: readonly string[];
  models: ReadonlyArray<Pick<ModelDescriptor, 'id' | 'displayName'>>;
  compareTargets: { modelIds: string[]; mentionedModelIds: string[]; cleanedPrompt: string };
}): { compareModelIds: string[]; cleanedPrompt: string; expandedPrompt?: string } {
  if (!params.alreadyExpanded) {
    return {
      compareModelIds: params.compareTargets.modelIds,
      cleanedPrompt: params.compareTargets.cleanedPrompt,
    };
  }
  const expandedTargets = resolveEffectiveCompareTargets(params.pickerModelIds, params.rawText, params.models);
  return {
    compareModelIds: expandedTargets.modelIds,
    cleanedPrompt: expandedTargets.cleanedPrompt,
    expandedPrompt: expandedTargets.cleanedPrompt,
  };
}

export function updateCompareSelectionAndDraft(params: {
  store: Pick<OsmatProductStore, 'compareModelIds' | 'setCompareModelIds' | 'models' | 'setComposerText'>;
  composerTextRef: MutableRefObject<string>;
  draftScopeKey: string;
  removeModelId?: string;
}): void {
  const { store, composerTextRef, draftScopeKey, removeModelId } = params;
  const validModelIds = store.models.length > 0 ? new Set(store.models.map((m) => m.id)) : null;
  const nextPickerIds = removeModelId === undefined
    ? []
    : (store.compareModelIds ?? []).filter((m) => m !== removeModelId && (!validModelIds || validModelIds.has(m.trim())));
  store.setCompareModelIds?.(nextPickerIds);
  const currentText = composerTextRef.current;
  const nextText = stripModelMentionsFromPrompt(currentText, store.models, removeModelId);
  if (nextText !== currentText) {
    composerTextRef.current = nextText;
    writeSessionDraft(draftScopeKey, nextText);
    store.setComposerText(nextText);
  }
}

export function submitLocalOrComparePrompt(params: {
  store: OsmatProductStore;
  compareModelIds: readonly string[];
  cleanedPrompt: string;
  composerText: string;
  expandedPrompt?: string;
  submittedDraft: string;
  submittedScopeKey: string;
  draftScopeKeyRef: MutableRefObject<string>;
  composerTextRef: MutableRefObject<string>;
  activeModel?: DocumentSubmitModelLike | null;
  isEn?: boolean;
  docPreflightRef?: MutableRefObject<boolean>;
  extractFetchImpl?: DocumentExtractFetchFn;
}): void {
  const {
    store,
    compareModelIds,
    cleanedPrompt,
    composerText,
    submittedDraft,
    submittedScopeKey,
    draftScopeKeyRef,
    composerTextRef,
    activeModel,
    isEn = false,
    docPreflightRef,
    extractFetchImpl,
  } = params;
  const onAccepted = () => {
    triggerOsmatHaptic('confirm');
    clearSubmittedComposerText({
      submittedScopeKey,
      submittedDraft,
      currentScopeKey: draftScopeKeyRef.current,
      composerTextRef,
      setComposerText: store.setComposerText,
    });
  };
  if (compareModelIds.length >= MIN_COMPARE_TARGETS && store.sendComparePrompt) {
    void store.sendComparePrompt([...compareModelIds], {
      overrideText: params.expandedPrompt ?? (cleanedPrompt !== composerText ? cleanedPrompt : undefined),
      ...(params.expandedPrompt !== undefined ? { alreadyExpanded: true } : {}),
      onAccepted,
    });
    return;
  }
  runWithDocumentSubmitPreflight({
    documents: store.attachedDocuments ?? [],
    activeModel,
    connectionMode: store.connectionMode,
    isEn,
    inFlightRef: docPreflightRef,
    scopeKey: submittedScopeKey,
    scopeKeyRef: draftScopeKeyRef,
    fetchImpl: extractFetchImpl,
    onError: store.pushToast,
    onReady: (resolvedDocuments) => {
      void store.sendPrompt(params.expandedPrompt, undefined, {
        ...(params.expandedPrompt !== undefined ? { alreadyExpanded: true } : {}),
        onAccepted,
        ...(resolvedDocuments?.length ? { documents: resolvedDocuments } : {}),
      });
    },
  });
}

export interface MultiModelTargetPickerProps {
  models: readonly ModelDescriptor[];
  selectedModelIds: readonly string[];
  onChangeSelected: (next: string[]) => void;
  pinnedModelIds?: readonly string[];
  onTogglePinModel?: (modelId: string) => void;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  isEn: boolean;
  isMobile: boolean;
  composerCardRef: RefObject<HTMLFormElement | null>;
  disabled?: boolean;
}

export const MultiModelTargetPicker = memo(function MultiModelTargetPicker({
  models,
  selectedModelIds,
  onChangeSelected,
  pinnedModelIds,
  onTogglePinModel,
  open,
  onToggle,
  onClose,
  isEn,
  isMobile,
  composerCardRef,
  disabled = false,
}: MultiModelTargetPickerProps) {
  const autoId = useId();
  const headingId = `osmat-compare-picker-title-${autoId}`;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [query, setQuery] = useState('');
  const [activeTags, setActiveTags] = useState<ModelCapabilityTag[]>([]);
  const imeGuard = useImeCompositionGuard({ scopeKey: open ? 'open' : 'closed' });
  const activeSelectedIds = useMemo(() => {
    const validIds = new Set(models.map((m) => m.id));
    return selectedModelIds.filter((id) => validIds.has(id.trim()));
  }, [models, selectedModelIds]);
  const selectedSet = useMemo(() => new Set(activeSelectedIds), [activeSelectedIds]);
  const isRendered = models.length >= MIN_COMPARE_TARGETS;
  const popoverStyle = useComposerPopoverStyle({
    open: open && isRendered, anchorRef: wrapRef, composerCardRef, isMobile, desiredDesktopWidth: 312,
  });
  const availableTags = useMemo(() => getAvailableCapabilityTags(models), [models]);
  const effectiveTags = useMemo(
    () => activeTags.filter((tag) => availableTags.includes(tag)),
    [activeTags, availableTags],
  );
  const trimmedQuery = query.trim();
  const { pinned, remaining, ordered } = useMemo(
    () => filterAndPartitionModels(models, { query: trimmedQuery, activeTags: effectiveTags, pinnedModelIds }),
    [models, trimmedQuery, effectiveTags, pinnedModelIds],
  );
  const pinnedSet = useMemo(() => new Set(pinned.map((m) => m.id)), [pinned]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setActiveTags([]);
    }
  }, [open]);

  useComposerPopoverFocus({
    open: open && isRendered,
    ready: Boolean(popoverStyle),
    containerRef: popoverRef,
    triggerRef: wrapRef,
    onEscape: onClose,
  });

  useEffect(() => {
    if (!open && selectedModelIds.length === 0) return;
    void import('../styles/compare-cards.css');
  }, [open, selectedModelIds.length]);

  if (!isRendered) return null;

  const toggleModel = (modelId: string) => {
    if (selectedSet.has(modelId)) {
      onChangeSelected(activeSelectedIds.filter((id) => id !== modelId));
      return;
    }
    if (activeSelectedIds.length >= MAX_COMPARE_TARGETS) return;
    onChangeSelected([...activeSelectedIds, modelId]);
  };

  const count = activeSelectedIds.length;
  const active = count >= MIN_COMPARE_TARGETS;
  const toggleTag = (tag: ModelCapabilityTag) =>
    setActiveTags((prev) => (prev.includes(tag) ? prev.filter((item) => item !== tag) : [...prev, tag]));

  const rovingOptionStates = ordered.map((m) => {
    const checked = selectedSet.has(m.id);
    return {
      active: checked,
      disabled: !checked && count >= MAX_COMPARE_TARGETS,
    };
  });
  const orderedIndexMap = new Map(ordered.map((m, idx) => [m.id, idx]));

  const renderOptionRow = (m: ModelDescriptor) => {
    const idx = orderedIndexMap.get(m.id) ?? 0;
    const checked = selectedSet.has(m.id);
    const limitReached = !checked && count >= MAX_COMPARE_TARGETS;
    const isPinned = pinnedSet.has(m.id);
    return (
      <div key={m.id} className="compare-picker-row">
        <button
          type="button"
          role="option"
          tabIndex={resolveRovingTabIndex(rovingOptionStates, idx)}
          aria-selected={checked}
          disabled={limitReached}
          className={`compare-picker-item${checked ? ' is-selected' : ''}`}
          onClick={() => toggleModel(m.id)}
        >
          <span className={`compare-picker-check${checked ? ' is-checked' : ''}`} aria-hidden="true">
            {checked ? <IconCheck size={12} /> : null}
          </span>
          <ModelVendorIcon modelId={m.id} provider={m.provider} size={15} />
          <span className="compare-picker-item-text">
            <span className="compare-picker-item-name">{m.displayName || m.id}</span>
            <span className="compare-picker-item-sub">
              <span className="compare-picker-item-meta">{m.provider}</span>
              <ModelCapabilityBadges model={m} isEn={isEn} />
            </span>
          </span>
        </button>
        {onTogglePinModel ? (
          <ModelPinButton
            modelId={m.id}
            displayName={m.displayName || m.id}
            pinned={isPinned}
            isEn={isEn}
            onTogglePin={onTogglePinModel}
          />
        ) : null}
      </div>
    );
  };
  const label = isEn ? 'Compare' : '对比';
  const ariaLabel = count > 0
    ? (isEn ? `Compare models (${count} selected)` : `多模型对比（已选 ${count} 个）`)
    : (isEn ? 'Compare 2 to 4 models in parallel' : '选择 2–4 个模型并行对比');

  return (
    <div ref={wrapRef} className="composer-tier-wrap" data-composer-popover="compare-models">
      <button
        type="button"
        className={`composer-tool-btn compare-picker-trigger${open || active ? ' active' : ''}`}
        aria-expanded={open}
        aria-label={ariaLabel}
        title={ariaLabel}
        disabled={disabled}
        onClick={onToggle}
      >
        <IconLayers size={15} />
        <span className="composer-tool-label">{label}</span>
        {count > 0 ? <span className="compare-picker-count tabular">{count}</span> : null}
      </button>

      {open && popoverStyle && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={popoverRef}
              tabIndex={-1}
              className="composer-popover compare-picker-popover"
              style={popoverStyle}
              role="dialog"
              aria-label={isEn ? 'Select models to compare' : '选择并行对比模型'}
              data-composer-popover="compare-models-menu"
            >
              <div className="compare-picker-header">
                <div className="compare-picker-title-row">
                  <span id={headingId} className="compare-picker-title">
                    {isEn ? 'Parallel Compare (2–4)' : '并行模型对比 (2–4)'}
                  </span>
                  <span className="compare-picker-hint tabular">
                    {count}/{MAX_COMPARE_TARGETS}
                  </span>
                </div>
                <div className="compare-picker-header-actions">
                  {count > 0 ? (
                    <button
                      type="button"
                      className="btn btn-compact btn-subtle"
                      onClick={() => onChangeSelected([])}
                    >
                      {isEn ? 'Clear' : '清空'}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-compact btn-subtle"
                    onClick={onClose}
                    aria-label={isEn ? 'Close' : '关闭'}
                  >
                    <IconClose size={13} />
                  </button>
                </div>
              </div>

              <div className="compare-picker-search-wrap">
                <div className="composer-ws-search">
                  <IconSearch size={13} className="composer-ws-search-icon" />
                  <input
                    type="search"
                    value={query}
                    {...imeGuard.inputProps}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={isEn ? 'Filter models…' : '筛选模型…'}
                    aria-label={isEn ? 'Filter compare models' : '筛选对比模型'}
                  />
                  {query ? (
                    <button
                      type="button"
                      className="remote-search-clear"
                      onClick={() => setQuery('')}
                      aria-label={isEn ? 'Clear' : '清空'}
                    >
                      <IconClose size={11} />
                    </button>
                  ) : null}
                </div>
              </div>
              <ModelCapabilityFilterChips
                availableTags={availableTags}
                activeTags={effectiveTags}
                onToggleTag={toggleTag}
                isEn={isEn}
                className="is-compare"
              />

              <div
                className="compare-picker-list"
                role="listbox"
                aria-labelledby={headingId}
                aria-multiselectable="true"
                onKeyDownCapture={(event) => {
                  handleRovingSelectionKeyDown(event, { mode: 'listbox' });
                }}
              >
                {ordered.length > 0 ? (
                  <>
                    {pinned.length > 0 ? (
                      <>
                        <div className="composer-model-group-label">{isEn ? 'Pinned' : '已置顶'}</div>
                        {pinned.map(renderOptionRow)}
                        {remaining.length > 0 ? (
                          <div className="composer-model-group-label">{isEn ? 'All models' : '全部模型'}</div>
                        ) : null}
                      </>
                    ) : null}
                    {remaining.map(renderOptionRow)}
                  </>
                ) : (
                  <ModelFilterEmptyState
                    message={isEn ? 'No models match active filters' : '当前筛选条件无匹配模型'}
                    isEn={isEn}
                    onReset={() => {
                      setQuery('');
                      setActiveTags([]);
                    }}
                  />
                )}
              </div>

              <div className="compare-picker-footer">
                {count < MIN_COMPARE_TARGETS
                  ? (isEn ? 'Pick at least 2 models or type @model: in prompt (read-only mode)' : '选择 2–4 个模型或在输入框用 @model: 指定（只读安全执行）')
                  : (isEn ? `Ready: ${count} models will stream side by side (read-only)` : `已就绪：将并行流式对比 ${count} 个模型（只读模式）`)}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
});

export const MultiModelSelectedBar = memo(function MultiModelSelectedBar({
  modelIds,
  models,
  isEn,
  onRemove,
  onClear,
}: {
  modelIds: readonly string[];
  models: readonly ModelDescriptor[];
  isEn: boolean;
  onRemove: (modelId: string) => void;
  onClear: () => void;
}) {
  useEffect(() => {
    if (modelIds.length === 0) return;
    void import('../styles/compare-cards.css');
  }, [modelIds.length]);

  if (modelIds.length === 0) return null;
  const byId = new Map(models.map((m) => [m.id, m]));
  return (
    <div className="compare-selected-bar" role="region" aria-label={isEn ? 'Selected compare models' : '已选并行对比模型'}>
      <span className="compare-selected-label">
        <IconLayers size={13} />
        <span>{isEn ? 'Compare:' : '并排对比:'}</span>
      </span>
      <div className="compare-selected-chips">
        {modelIds.map((id) => {
          const m = byId.get(id);
          return (
            <span key={id} className="compare-target-chip">
              <ModelVendorIcon modelId={id} provider={m?.provider} size={12} />
              <span className="compare-target-chip-name">{m?.displayName || id}</span>
              <button
                type="button"
                className="compare-target-chip-remove"
                aria-label={isEn ? `Remove ${m?.displayName || id}` : `移除 ${m?.displayName || id}`}
                onClick={() => onRemove(id)}
              >
                <IconClose size={11} />
              </button>
            </span>
          );
        })}
      </div>
      {modelIds.length < MIN_COMPARE_TARGETS ? (
        <span className="compare-selected-need">
          {isEn ? 'Add 1 more' : '再选 1 个'}
        </span>
      ) : null}
      <button type="button" className="compare-selected-clear" onClick={onClear}>
        {isEn ? 'Clear' : '清除'}
      </button>
    </div>
  );
});
