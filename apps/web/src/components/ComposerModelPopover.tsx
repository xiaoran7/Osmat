/**
 * Osmat v2.5.0 — Viewport-Aware Model & Preferences Popover (`ComposerModelPopover.tsx`).
 * - Portaled to `document.body` with live visualViewport clamping so it NEVER clips past
 *   mobile (320px–390px) right/left edges, overlays the mobile composer, and stays scrollable
 *   above the virtual keyboard when `更多偏好` is expanded.
 * Author: Tanner
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { isSamplingLockedForModel } from '@osmat/plugins/wire-generation-params';
import type { ModelDescriptor, ModelStrengthProfile } from '@osmat/protocol';
import { getModelProviderPreset } from '../constants/modelProviderPresets';
import { useI18n } from '../i18n/messages';
import {
  filterAndPartitionModels,
  getAvailableCapabilityTags,
  type ModelCapabilityTag,
} from '../lib/modelCatalogFilters';
import { selectModelProfile, type ModelProviderProfile } from '../state/modelProviderProfiles';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore } from '../types/product';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import { canAutoFocusInput, createImeCompositionGuard, useImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { intentPreloadHandlers, preloadSettingsPage } from '../utils/viewPreloader';
import { GenerationParamsFields } from './GenerationParamsFields';
import { IconCheck, IconChevronRight, IconClose, IconSearch, IconSliders } from './Icons';
import {
  ModelCapabilityFilterChips,
  renderComposerModelRow,
} from './ModelCatalogControls';
import { ModelVendorIcon } from './ModelVendorIcon';

interface ComposerModelListProps {
  store: OsmatProductStore;
  magpiePlugin?: MagpiePluginStore;
  pinnedModelIds?: readonly string[];
  onTogglePinModel?: (modelId: string) => void;
  advOpen: boolean;
  onAdvOpenChange: (next: boolean) => void;
  strengthItems: ReadonlyArray<{ value: ModelStrengthProfile; label: string; desc: string }>;
  onSelectAgent: (agentId: string) => void;
  onClose: () => void;
}

const VIEWPORT_GUTTER = 12;

export interface PopoverRectInput {
  vpW: number;
  vpH: number;
  vpOffsetTop?: number;
  windowInnerH: number;
  isMobile: boolean;
  triggerRect: { left: number; top: number; width: number; right?: number; bottom?: number } | null;
  cardRect: { left: number; top: number; width: number; right?: number; bottom?: number } | null;
  desiredDesktopWidth?: number;
  align?: 'start' | 'center' | 'end';
  cssZoom?: number;
}

export function computeComposerPopoverBounds(input: PopoverRectInput): {
  left: number;
  right: number | 'auto';
  bottom: number;
  width: number | 'auto';
  maxHeight: number;
} | null {
  const z = input.cssZoom && Number.isFinite(input.cssZoom) && input.cssZoom > 0.1 ? input.cssZoom : 1;
  const vpW = input.vpW / z;
  const windowInnerH = input.windowInnerH / z;
  const scaleRect = (r: { left: number; top: number; width: number; right?: number } | null) =>
    r
      ? {
          left: r.left / z,
          top: r.top / z,
          width: r.width / z,
          right: (r.right ?? r.left + r.width) / z,
        }
      : null;
  const card = scaleRect(input.cardRect);
  const trigger = scaleRect(input.triggerRect) ?? card;
  if (!trigger) return null;
  const centered = input.align === 'center';
  const gap = input.isMobile ? 8 : 10;
  const viewportTop = (input.vpOffsetTop ?? 0) / z;
  const top = !input.isMobile && centered && card ? card.top : trigger.top;
  const viewportBottom = viewportTop + input.vpH / z;
  const constrained = top - viewportTop - 64 - gap < 136;
  const above = Math.min(top, viewportBottom) - viewportTop - (constrained ? VIEWPORT_GUTTER : 64) - gap;
  const below = viewportBottom - VIEWPORT_GUTTER - (input.triggerRect?.bottom ?? input.cardRect?.bottom ?? Infinity) / z - gap;
  const flip = constrained && below > above;
  const maxHeight = Math.min(520, Math.max(0, Math.floor(flip ? below : above)));
  const edge = flip ? viewportBottom - VIEWPORT_GUTTER : Math.min(top, viewportBottom) - gap;
  const bottom = Math.max(VIEWPORT_GUTTER, Math.round(windowInnerH - edge));

  if ((input.isMobile || vpW <= 700) && !centered && !input.desiredDesktopWidth) {
    return {
      left: VIEWPORT_GUTTER,
      right: VIEWPORT_GUTTER,
      bottom,
      width: 'auto',
      maxHeight,
    };
  }

  const width = Math.max(0, Math.min(input.desiredDesktopWidth ?? 320, Math.floor(vpW - VIEWPORT_GUTTER * 2)));
  const center = input.isMobile && card ? card : trigger;
  const idealLeft = centered
    ? center.left + (center.width - width) / 2
    : input.align === 'end' ? trigger.right - width : trigger.left;
  const left = Math.max(VIEWPORT_GUTTER, Math.min(Math.round(idealLeft), Math.floor(vpW - width - VIEWPORT_GUTTER)));
  return {
    left,
    right: 'auto',
    bottom,
    width,
    maxHeight,
  };
}

export interface WorkspacePopoverLayoutInput {
  vpW: number;
  vpH: number;
  vpOffsetTop?: number;
  windowInnerH: number;
  safeTop?: number;
  safeBottom?: number;
  isMobile: boolean;
  triggerRect: { left: number; top: number; bottom: number; width: number } | null;
  cardRect: { left: number; top: number; bottom: number; width: number } | null;
  desiredDesktopWidth: number;
  cssZoom?: number;
}

export interface WorkspacePopoverLayoutResult {
  isMobileSheet: boolean;
  style: CSSProperties;
}

export function computeWorkspacePopoverLayout(
  input: WorkspacePopoverLayoutInput,
): WorkspacePopoverLayoutResult | null {
  const z = input.cssZoom && Number.isFinite(input.cssZoom) && input.cssZoom > 0.1 ? input.cssZoom : 1;
  const vpW = Math.round(input.vpW / z);
  const vpH = Math.round(input.vpH / z);
  const vpOffsetTop = Math.round((input.vpOffsetTop ?? 0) / z);
  const winH = Math.round(input.windowInnerH / z);
  const topClearance = Math.max(64, Math.round((input.safeTop ?? 0) / z) + 56);
  const safeBottom = Math.max(0, Math.round((input.safeBottom ?? 0) / z));

  const anchor = input.triggerRect ?? input.cardRect;
  if (!anchor) return null;
  const anchorTop = anchor.top / z;
  const anchorBottom = anchor.bottom / z;
  if (input.isMobile || vpW <= 700) {
    const start = vpOffsetTop + topClearance;
    const end = vpOffsetTop + vpH - (vpOffsetTop + vpH < winH ? 0 : safeBottom) - 8;
    const upperEdge = Math.min(end, anchorTop - 8);
    const lowerEdge = Math.max(start, anchorBottom + 8);
    const above = upperEdge - start;
    const below = end - lowerEdge;
    const flip = above < 220 && below > above;
    const maxHeight = Math.max(0, Math.floor(Math.min(vpH * 0.72, flip ? below : above)));
    return {
      isMobileSheet: true,
      style: {
        position: 'fixed',
        left: '12px',
        right: '12px',
        bottom: flip ? 'auto' : `${winH - upperEdge}px`,
        top: flip ? `${lowerEdge}px` : 'auto',
        width: 'auto',
        maxWidth: 'none',
        maxHeight: `${maxHeight}px`,
      },
    };
  }

  const gap = 10;
  const width = Math.min(input.desiredDesktopWidth, Math.max(200, vpW - VIEWPORT_GUTTER * 2));
  const left = Math.max(VIEWPORT_GUTTER, Math.min(Math.round(anchor.left / z), vpW - width - VIEWPORT_GUTTER));
  const availAbove = Math.floor(anchorTop - topClearance - gap);
  const availBelow = Math.floor(winH - anchorBottom - gap - VIEWPORT_GUTTER);

  if (availAbove >= 180 || availAbove >= availBelow) {
    const bottom = Math.max(VIEWPORT_GUTTER, Math.round(winH - anchorTop + gap));
    const maxHeight = Math.max(120, Math.min(480, availAbove));
    return {
      isMobileSheet: false,
      style: {
        position: 'fixed',
        left: `${left}px`,
        right: 'auto',
        bottom: `${bottom}px`,
        top: 'auto',
        width: `${width}px`,
        maxHeight: `${maxHeight}px`,
      },
    };
  }

  const top = Math.max(topClearance, Math.round(anchorBottom + gap));
  const maxHeight = Math.max(120, Math.min(480, availBelow));
  return {
    isMobileSheet: false,
    style: {
      position: 'fixed',
      left: `${left}px`,
      right: 'auto',
      top: `${top}px`,
      bottom: 'auto',
      width: `${width}px`,
      maxHeight: `${maxHeight}px`,
    },
  };
}

type AnchorRef = RefObject<HTMLElement | null>;

export function useComposerReflow(
  open: boolean,
  anchorRef: AnchorRef | undefined,
  composerCardRef: AnchorRef | undefined,
  measure: () => void,
) {
  useLayoutEffect(() => {
    if (!open) return;
    const anchor = anchorRef?.current;
    const card = composerCardRef?.current;
    const origin = anchor ?? card;
    const viewport = window.visualViewport;
    measure();

    let rafId: number | null = null;
    const onReflow = (event: Event) => {
      if (event.target instanceof Element && !event.target.contains(origin ?? null)) return;
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    const containers = ['.remote-composer-shell', '.remote-composer-dock', '.remote-console'];
    for (const element of [anchor, card, ...containers.map(selector => origin?.closest(selector))]) {
      if (element) observer?.observe(element, { box: 'border-box' });
    }
    window.addEventListener('resize', onReflow, { passive: true });
    window.addEventListener('scroll', onReflow, { capture: true, passive: true });
    viewport?.addEventListener('resize', onReflow);
    viewport?.addEventListener('scroll', onReflow);
    return () => {
      observer?.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onReflow, true);
      viewport?.removeEventListener('resize', onReflow);
      viewport?.removeEventListener('scroll', onReflow);
    };
  }, [open, anchorRef, composerCardRef, measure]);
}

export function useComposerPopoverStyle({
  open = true, anchorRef, composerCardRef, isMobile, desiredDesktopWidth, align,
}: Pick<PopoverRectInput, 'isMobile' | 'desiredDesktopWidth' | 'align'> & {
  open?: boolean;
  anchorRef: AnchorRef;
  composerCardRef?: AnchorRef;
}): CSSProperties | null {
  const [style, setStyle] = useState<CSSProperties | null>(null);
  const measure = useCallback(() => {
    const viewport = window.visualViewport;
    const bounds = computeComposerPopoverBounds({
      vpW: viewport?.width ?? window.innerWidth,
      vpH: viewport?.height ?? window.innerHeight,
      vpOffsetTop: viewport?.offsetTop ?? 0,
      windowInnerH: window.innerHeight,
      triggerRect: anchorRef.current?.getBoundingClientRect() ?? null,
      cardRect: composerCardRef?.current?.getBoundingClientRect() ?? null,
      isMobile, desiredDesktopWidth, align, cssZoom: getActiveCssZoom(),
    });
    if (!bounds) return;
    setStyle(previous => previous && previous.left === bounds.left && previous.right === bounds.right &&
      previous.bottom === bounds.bottom && previous.width === bounds.width && previous.maxHeight === bounds.maxHeight
      ? previous
      : { ...bounds, position: 'fixed', top: 'auto', maxWidth: bounds.width === 'auto' ? 'none' : undefined });
  }, [anchorRef, composerCardRef, isMobile, desiredDesktopWidth, align]);
  useComposerReflow(open, anchorRef, composerCardRef, measure);
  return open ? style : null;
}

function isHiddenInPopover(el: HTMLElement, container: HTMLElement): boolean {
  let node: HTMLElement | null = el;
  while (node && node !== container) {
    if (node.hidden) return true;
    const parent: HTMLElement | null = node.parentElement;
    if (parent && parent.tagName === 'DETAILS' && !(parent as HTMLDetailsElement).open && node.tagName !== 'SUMMARY') {
      return true;
    }
    node = parent;
  }
  return false;
}

function queryVisiblePopoverElement(container: HTMLElement, selector: string): HTMLElement | null {
  for (const el of container.querySelectorAll<HTMLElement>(selector)) {
    if (!isHiddenInPopover(el, container)) return el;
  }
  return null;
}

export function findInitialPopoverFocusTarget(container: HTMLElement): HTMLElement | null {
  return (
    (canAutoFocusInput() ? queryVisiblePopoverElement(container, 'input[type="search"]:not(:disabled)') : null) ??
    queryVisiblePopoverElement(
      container,
      'button[aria-checked="true"]:not(:disabled), button[aria-selected="true"]:not(:disabled), button[aria-pressed="true"]:not(:disabled)',
    ) ??
    queryVisiblePopoverElement(container, 'input[type="range"]:not(:disabled)') ??
    queryVisiblePopoverElement(container, 'button:not(:disabled)')
  );
}

function resolveTriggerElement(trigger: HTMLElement | null | undefined): HTMLElement | null {
  if (!trigger) return null;
  if (trigger.tagName === 'BUTTON' || trigger.tabIndex >= 0) return trigger;
  return trigger.querySelector<HTMLElement>('button:not(:disabled)') ?? trigger;
}

export interface ComposerPopoverFocusOptions {
  open: boolean;
  ready?: boolean;
  containerRef: RefObject<HTMLElement | null>;
  triggerRef?: RefObject<HTMLElement | null>;
  focusKey?: string | number | boolean | null;
  onEscape?: () => void;
}

export function useComposerPopoverFocus({
  open,
  ready = true,
  containerRef,
  triggerRef,
  focusKey,
  onEscape,
}: ComposerPopoverFocusOptions): void {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const triggerRefLatest = useRef(triggerRef);
  if (open) triggerRefLatest.current = triggerRef;
  const keyboardDismissRef = useRef(false);
  const pointerOutsideRef = useRef(false);
  const fallbackTriggerRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    keyboardDismissRef.current = false;
    pointerOutsideRef.current = false;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    fallbackTriggerRef.current = active && typeof (active as HTMLElement).focus === 'function'
      ? (active as HTMLElement)
      : null;

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      const container = containerRef.current;
      pointerOutsideRef.current = Boolean(target && container && !container.contains(target));
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('pointerdown', onPointerDown, true);
    }

    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('pointerdown', onPointerDown, true);
      }
      const container = containerRef.current;
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      const focusInside = Boolean(container && active && container.contains(active));
      const shouldRestore = keyboardDismissRef.current || (focusInside && !pointerOutsideRef.current);
      keyboardDismissRef.current = false;
      pointerOutsideRef.current = false;
      if (!shouldRestore) return;
      const trigger = resolveTriggerElement(triggerRefLatest.current?.current) ?? fallbackTriggerRef.current;
      if (trigger && trigger.isConnected !== false && !(trigger as HTMLButtonElement).disabled) {
        trigger.focus();
      }
    };
  }, [open, containerRef]);

  useLayoutEffect(() => {
    if (!open || !ready) return;
    const container = containerRef.current;
    if (!container) return;
    keyboardDismissRef.current = false;
    const initialTarget = findInitialPopoverFocusTarget(container) ?? (container.hasAttribute?.('tabindex') ? container : null);
    initialTarget?.focus({ preventScroll: true });
  }, [open, ready, focusKey, containerRef]);

  useEffect(() => {
    if (!open || !ready) return;
    const container = containerRef.current;
    if (!container) return;

    const imeGuard = createImeCompositionGuard();
    const onCompositionStart = () => imeGuard.onCompositionStart();
    const onCompositionEnd = (event: CompositionEvent) => imeGuard.onCompositionEnd(event);
    const onFocusOut = () => imeGuard.onBlur();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || imeGuard.isComposingKeyEvent(event)) return;
      if (event.key === 'Escape') {
        if (queryVisiblePopoverElement(container, '[role="tooltip"].is-open')) return;
        keyboardDismissRef.current = true;
        pointerOutsideRef.current = false;
        if (onEscapeRef.current) {
          event.preventDefault();
          onEscapeRef.current();
        }
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const target = event.target as HTMLElement | null;
      if (!target || target.tagName !== 'BUTTON') return;
      if (target.closest?.('[role="radiogroup"], [role="listbox"], [role="tablist"]')) return;
      const items = Array.from(container.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
        .filter((item) => !isHiddenInPopover(item, container));
      const index = items.indexOf(target as HTMLButtonElement);
      if (index < 0) return;
      event.preventDefault();
      if (event.key === 'Home') items[0]?.focus();
      else if (event.key === 'End') items.at(-1)?.focus();
      else items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    };

    container.addEventListener('compositionstart', onCompositionStart);
    container.addEventListener('compositionend', onCompositionEnd);
    container.addEventListener('focusout', onFocusOut);
    container.addEventListener('keydown', onKeyDown);
    return () => {
      imeGuard.reset();
      container.removeEventListener('compositionstart', onCompositionStart);
      container.removeEventListener('compositionend', onCompositionEnd);
      container.removeEventListener('focusout', onFocusOut);
      container.removeEventListener('keydown', onKeyDown);
    };
  }, [open, ready, focusKey, containerRef]);
}

export function ComposerModelList({
  store,
  magpiePlugin,
  pinnedModelIds,
  onTogglePinModel,
  advOpen,
  onAdvOpenChange,
  strengthItems,
  onSelectAgent,
  onClose,
}: ComposerModelListProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const savedProfiles = store.settings.modelProfiles ?? [];
  const activeProfileId = store.settings.activeModelProfileId || savedProfiles[0]?.id || '';
  const [switchingProfileId, setSwitchingProfileId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [activeTags, setActiveTags] = useState<ModelCapabilityTag[]>([]);
  const switchingRef = useRef(false);
  const mountedRef = useRef(true);
  const listRef = useRef<HTMLDivElement>(null);
  const storeRef = useRef(store);
  storeRef.current = store;
  const imeGuard = useImeCompositionGuard({ scopeKey: activeProfileId });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setQuery('');
    setActiveTags([]);
  }, [activeProfileId]);

  const isSwitchingProfile = switchingProfileId !== null;
  const handleSelectProfile = (target: ModelProviderProfile) => {
    if (isSwitchingProfile || switchingRef.current) return Promise.resolve(false);
    return selectModelProfile(storeRef.current, target, {
      activeProfileId,
      lock: switchingRef,
      onSwitchingChange: (profileId) => {
        if (mountedRef.current) setSwitchingProfileId(profileId);
      },
    });
  };
  const trimmed = query.trim();
  const availableTags = getAvailableCapabilityTags(store.models);
  const effectiveTags = activeTags.filter((tag) => availableTags.includes(tag));
  const { pinned, remaining, ordered } = filterAndPartitionModels(store.models, {
    query: trimmed,
    activeTags: effectiveTags,
    pinnedModelIds,
  });
  const pinnedSet = new Set(pinned.map((m) => m.id));
  const toggleTag = (tag: ModelCapabilityTag) =>
    setActiveTags((prev) => (prev.includes(tag) ? prev.filter((item) => item !== tag) : [...prev, tag]));

  const renderModelRow = (m: ModelDescriptor) =>
    renderComposerModelRow({
      model: m,
      selected: m.id === (store.selectedModelId || store.models[0]?.id),
      pinned: pinnedSet.has(m.id),
      isEn,
      disabled: isSwitchingProfile,
      onSelect: () => {
        store.setSelectedModelId(m.id);
        onClose();
      },
      onTogglePin: onTogglePinModel,
    });

  return (
    <>
      {savedProfiles.length >= 2 ? (
        <div className="composer-profile-section">
          <div className="composer-profile-head">
            <span className="composer-tier-section-label">{t.providerProfilesLabel}</span>
            {isSwitchingProfile ? (
              <span className="composer-profile-status" role="status" aria-live="polite">
                {t.switchingProviderProfile}
              </span>
            ) : null}
          </div>
          <div
            className="ctx-agent-chips composer-profile-chips"
            role="group"
            aria-label={t.providerProfilesLabel}
          >
            {savedProfiles.map((profile) => {
              const active = profile.id === activeProfileId;
              const preset = getModelProviderPreset(profile.presetId);
              return (
                <button
                  key={profile.id}
                  type="button"
                  className={`ctx-agent-pill composer-profile-pill${active ? ' active' : ''}`}
                  aria-pressed={active}
                  aria-busy={isSwitchingProfile}
                  title={profile.name}
                  onClick={() => void handleSelectProfile(profile)}
                >
                  <ModelVendorIcon provider={preset.vendorIconKey} size={13} />
                  <span className="composer-profile-pill-name">{profile.name}</span>
                  {active ? <IconCheck size={12} /> : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {store.models.length > 0 ? (
        <>
          <div className="composer-ws-search">
            <IconSearch size={13} className="composer-ws-search-icon" />
            <input
              type="search"
              value={query}
              disabled={isSwitchingProfile}
              {...imeGuard.inputProps}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (imeGuard.isComposingKeyEvent(e)) return;
                if (e.key === 'ArrowDown') {
                  const first = listRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)');
                  if (first) {
                    e.preventDefault();
                    first.focus();
                  }
                } else if (e.key === 'Enter' && (trimmed || effectiveTags.length > 0) && !isSwitchingProfile) {
                  const firstMatch = ordered[0];
                  if (firstMatch) {
                    e.preventDefault();
                    store.setSelectedModelId(firstMatch.id);
                    onClose();
                  }
                }
              }}
              placeholder={t.filterModelsPlaceholder}
              aria-label={t.filterModelsAria}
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
          <ModelCapabilityFilterChips
            availableTags={availableTags}
            activeTags={effectiveTags}
            onToggleTag={toggleTag}
            isEn={isEn}
            disabled={isSwitchingProfile}
          />
          <div ref={listRef} className="composer-model-scroll">
            {ordered.length > 0 ? (
              <>
                {pinned.length > 0 ? (
                  <>
                    <div className="composer-model-group-label">{isEn ? 'Pinned' : '已置顶'}</div>
                    {pinned.map(renderModelRow)}
                    {remaining.length > 0 ? (
                      <div className="composer-model-group-label">{isEn ? 'All models' : '全部模型'}</div>
                    ) : null}
                  </>
                ) : null}
                {remaining.map(renderModelRow)}
              </>
            ) : (
              <div className="composer-ctx-empty model-filter-empty" role="status">
                <span>
                  {trimmed ? t.noMatchingModels(trimmed) : (isEn ? 'No models match active filters' : '当前筛选条件无匹配模型')}
                </span>
                <button
                  type="button"
                  className="model-filter-reset-btn"
                  onClick={() => {
                    setQuery('');
                    setActiveTags([]);
                  }}
                >
                  {isEn ? 'Reset filters' : '重置筛选'}
                </button>
              </div>
            )}
          </div>
        </>
      ) : (
        <button
          type="button"
          className="remote-attach-menu-item composer-connect-model-item"
          {...intentPreloadHandlers(preloadSettingsPage)}
          onClick={() => {
            onClose();
            store.setSettingsOpen(true);
          }}
        >
          <IconSliders size={15} style={{ flexShrink: 0 }} />
          <span className="composer-connect-model-text">{t.connectModelFirst}</span>
          <IconChevronRight size={14} style={{ flexShrink: 0, opacity: 0.6 }} />
        </button>
      )}

      <details
        className="composer-adv-disclosure"
        open={advOpen}
        onToggle={(e) => onAdvOpenChange(e.currentTarget.open)}
      >
        <summary className="composer-adv-summary">
          <span className="composer-adv-summary-label">{t.morePrefs}</span>
          <IconChevronRight size={13} style={{ flexShrink: 0 }} />
        </summary>
        <div className="composer-adv-body">
          {store.agents.length > 1 ? (
            <div className="composer-adv-group">
              <span className="composer-tier-section-label">{t.agentLabel}</span>
              <div className="ctx-agent-chips">
                {store.agents.map((ag) => {
                  const active = store.selectedAgentId === ag.id;
                  return (
                    <button
                      key={ag.id}
                      type="button"
                      disabled={!ag.available}
                      className="ctx-agent-pill"
                      aria-pressed={active}
                      onClick={() => onSelectAgent(ag.id)}
                    >
                      <span>{ag.id === 'osmat' ? t.osmatDefault : ag.label}</span>
                      {active ? <IconCheck size={13} /> : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="composer-adv-group">
            <span className="composer-tier-section-label">{t.tierLabel}</span>
            <div className="composer-tier-list">
              {strengthItems.map((item) => {
                const selected = store.strengthProfile === item.value;
                return (
                  <button
                    key={item.value}
                    type="button"
                    className="composer-tier-option"
                    aria-pressed={selected}
                    onClick={() => store.setStrengthProfile(item.value)}
                  >
                    <span className="composer-tier-option-main">
                      <strong>{item.label}</strong>
                      <small>{item.desc}</small>
                    </span>
                    {selected ? <IconCheck size={14} /> : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="composer-adv-group">
            {(() => {
              const activeModel = store.models.find((m) => m.id === (store.selectedModelId || store.models[0]?.id));
              const activeProfile = (store.settings.modelProfiles ?? []).find(
                (p) => p.id === (store.settings.activeModelProfileId ?? store.settings.modelProfiles?.[0]?.id),
              );
              const lock = isSamplingLockedForModel(activeModel, store.effortLevel);
              return (
                <GenerationParamsFields
                  variant="composer"
                  value={store.generationParams}
                  fallbackParams={activeProfile?.generationParams}
                  modelMaxOutputTokens={activeModel?.maxOutputTokens}
                  samplingLockedReason={lock.reason}
                  onChange={(next) => store.setGenerationParams?.(next)}
                />
              );
            })()}
          </div>

          {magpiePlugin?.config.enabled ? (
            <div className="composer-adv-group">
              <span className="composer-tier-section-label">
                {locale === 'en' ? 'Magpie Account Pin' : 'Magpie 账号指定 (X-Magpie-Account)'}
              </span>
              <div className="ctx-agent-chips">
                <button
                  type="button"
                  className="ctx-agent-pill"
                  aria-pressed={!magpiePlugin.config.pinnedAccount}
                  onClick={() => void magpiePlugin.saveConfig({ pinnedAccount: '' })}
                >
                  <span>{locale === 'en' ? 'Auto Route' : '网关自动路由'}</span>
                  {!magpiePlugin.config.pinnedAccount ? <IconCheck size={13} /> : null}
                </button>
                {(magpiePlugin.dashboard?.accounts ?? []).slice(0, 6).map((acc) => {
                  const pinned = magpiePlugin.config.pinnedAccount === acc.id || magpiePlugin.config.pinnedAccount === acc.label;
                  return (
                    <button
                      key={acc.id}
                      type="button"
                      className="ctx-agent-pill"
                      aria-pressed={pinned}
                      onClick={() => void magpiePlugin.saveConfig({ pinnedAccount: acc.id })}
                    >
                      <span>{acc.label}</span>
                      {pinned ? <IconCheck size={13} /> : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </details>
    </>
  );
}
