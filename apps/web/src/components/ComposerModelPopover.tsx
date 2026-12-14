/**
 * Osmat v2.5.0 — Viewport-Aware Model & Preferences Popover (`ComposerModelPopover.tsx`).
 * - Portaled to `document.body` with live visualViewport clamping so it NEVER clips past
 *   mobile (320px–390px) right/left edges, NEVER overlaps the trigger pill, and stays scrollable
 *   above the virtual keyboard when `更多偏好` is expanded.
 * Author: Tanner
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { ModelStrengthProfile } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore, ProductEffortLevel } from '../types/product';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import { intentPreloadHandlers, preloadSettingsPage } from '../utils/viewPreloader';
import { IconCheck, IconChevronRight, IconSliders } from './Icons';
import { ModelVendorIcon } from './ModelVendorIcon';

export interface ComposerModelPopoverProps {
  store: OsmatProductStore;
  magpiePlugin?: MagpiePluginStore;
  isMobile: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  composerCardRef: RefObject<HTMLElement | null>;
  advOpen: boolean;
  onAdvOpenChange: (next: boolean) => void;
  strengthItems: ReadonlyArray<{ value: ModelStrengthProfile; label: string; desc: string }>;
  effortItems?: ReadonlyArray<{ value: ProductEffortLevel; label: string }>;
  onSelectAgent: (agentId: string) => void;
  onClose: () => void;
}

const VIEWPORT_GUTTER = 12;

export interface PopoverRectInput {
  vpW: number;
  vpH: number;
  windowInnerH: number;
  isMobile: boolean;
  triggerRect: { left: number; top: number; width: number; right?: number } | null;
  cardRect: { left: number; top: number; width: number; right?: number } | null;
  desiredDesktopWidth?: number;
  alignRight?: boolean;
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
  const trig = scaleRect(input.triggerRect);
  const card = scaleRect(input.cardRect);
  const refRect = input.isMobile ? (card ?? trig) : (trig ?? card);
  if (!refRect) return null;
  const gap = input.isMobile ? 8 : 10;
  const availAbove = Math.floor(refRect.top - 64 - gap);
  const maxHeight = Math.min(520, Math.max(120, availAbove));
  const bottom = Math.max(VIEWPORT_GUTTER, Math.round(windowInnerH - refRect.top + gap));

  if (input.isMobile || vpW <= 700) {
    return {
      left: VIEWPORT_GUTTER,
      right: VIEWPORT_GUTTER,
      bottom,
      width: 'auto',
      maxHeight,
    };
  }

  const desiredW = input.desiredDesktopWidth ?? 320;
  const width = Math.min(desiredW, Math.max(180, Math.floor(vpW - VIEWPORT_GUTTER * 2)));
  const idealLeft = input.alignRight
    ? (trig ? trig.right : refRect.right) - width
    : trig
      ? trig.left
      : refRect.left;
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

/**
 * Computes IME-safe, header-safe coordinates for `ComposerWorkspaceMenu`.
 * - Mobile (`isMobile || vpW <= 700`): renders as a bottom sheet anchored to the visible
 *   `visualViewport` bottom (right above the soft keyboard when IME is open), strictly clamped
 *   below top header + safe-area clearance so it never covers the header or detaches mid-air.
 * - Desktop: anchors above trigger with automatic downward flip if space above is tight.
 */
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

  if (input.isMobile || vpW <= 700) {
    const keyboardInset = Math.max(0, Math.round(winH - (vpOffsetTop + vpH)));
    const bottom = keyboardInset > 0 ? keyboardInset + 8 : Math.max(8, safeBottom + 8);
    const maxAvail = Math.max(140, Math.floor(vpH - topClearance - 16));
    const maxHeight = Math.min(Math.round(vpH * 0.72), maxAvail);
    return {
      isMobileSheet: true,
      style: {
        position: 'fixed',
        left: '8px',
        right: '8px',
        bottom: `${bottom}px`,
        top: 'auto',
        width: 'auto',
        maxWidth: 'none',
        maxHeight: `${maxHeight}px`,
      },
    };
  }

  const scale = (r: { left: number; top: number; bottom: number; width: number } | null) =>
    r ? { left: r.left / z, top: r.top / z, bottom: r.bottom / z, width: r.width / z } : null;
  const trig = scale(input.triggerRect);
  const card = scale(input.cardRect);
  const refRect = trig ?? card;
  if (!refRect) return null;

  const gap = 10;
  const width = Math.min(input.desiredDesktopWidth, Math.max(200, vpW - VIEWPORT_GUTTER * 2));
  const left = Math.max(VIEWPORT_GUTTER, Math.min(Math.round(refRect.left), vpW - width - VIEWPORT_GUTTER));
  const availAbove = Math.floor(refRect.top - topClearance - gap);
  const availBelow = Math.floor(winH - refRect.bottom - gap - VIEWPORT_GUTTER);

  if (availAbove >= 180 || availAbove >= availBelow) {
    const bottom = Math.max(VIEWPORT_GUTTER, Math.round(winH - refRect.top + gap));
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

  const top = Math.max(topClearance, Math.round(refRect.bottom + gap));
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

export function ComposerModelPopover({
  store,
  magpiePlugin,
  isMobile,
  anchorRef,
  composerCardRef,
  advOpen,
  onAdvOpenChange,
  strengthItems,
  onSelectAgent,
  onClose,
}: ComposerModelPopoverProps) {
  const { locale, t } = useI18n();
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [boxStyle, setBoxStyle] = useState<CSSProperties | null>(null);

  const measure = useCallback(() => {
    if (typeof window === 'undefined') return;
    const bounds = computeComposerPopoverBounds({
      vpW: Math.round(window.visualViewport?.width ?? window.innerWidth),
      vpH: Math.round(window.visualViewport?.height ?? window.innerHeight),
      windowInnerH: window.innerHeight,
      isMobile,
      triggerRect: anchorRef.current?.getBoundingClientRect() ?? null,
      cardRect: composerCardRef.current?.getBoundingClientRect() ?? null,
      cssZoom: getActiveCssZoom(),
    });
    if (!bounds) return;
    setBoxStyle((prev) => {
      const next: CSSProperties = {
        position: 'fixed',
        left: `${bounds.left}px`,
        right: bounds.right === 'auto' ? 'auto' : `${bounds.right}px`,
        bottom: `${bounds.bottom}px`,
        top: 'auto',
        width: bounds.width === 'auto' ? 'auto' : `${bounds.width}px`,
        ...(bounds.width === 'auto' ? { maxWidth: 'none' } : {}),
        maxHeight: `${bounds.maxHeight}px`,
      };
      if (
        prev &&
        prev.left === next.left &&
        prev.right === next.right &&
        prev.bottom === next.bottom &&
        prev.width === next.width &&
        prev.maxHeight === next.maxHeight
      ) {
        return prev;
      }
      return next;
    });
  }, [anchorRef, composerCardRef, isMobile]);

  useLayoutEffect(() => {
    measure();
  }, [measure, advOpen, store.models.length]);

  useEffect(() => {
    let rafId: number | null = null;
    const onReflow = (evt?: Event) => {
      if (evt?.type === 'scroll' && evt.target instanceof Node && popoverRef.current?.contains(evt.target)) {
        return;
      }
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => onReflow());
      if (composerCardRef.current) ro.observe(composerCardRef.current);
      if (anchorRef.current) ro.observe(anchorRef.current);
    }
    window.addEventListener('resize', onReflow, { passive: true });
    window.addEventListener('scroll', onReflow, { capture: true, passive: true });
    window.visualViewport?.addEventListener('resize', onReflow);
    window.visualViewport?.addEventListener('scroll', onReflow);
    return () => {
      ro?.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onReflow, true);
      window.visualViewport?.removeEventListener('resize', onReflow);
      window.visualViewport?.removeEventListener('scroll', onReflow);
    };
  }, [anchorRef, composerCardRef, measure]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={popoverRef}
      data-composer-popover="model"
      className="composer-model-popover is-portaled"
      role="dialog"
      aria-label={t.selectModel}
      style={boxStyle ?? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' }}
    >
      <div className="composer-tier-section-label">{t.selectModel}</div>
      {store.models.length > 0 ? (
        <div className="composer-model-scroll">
          {store.models.map((m) => {
            const selected = m.id === (store.selectedModelId || store.models[0]?.id);
            return (
              <button
                key={m.id}
                type="button"
                className={`composer-tier-option${selected ? ' selected' : ''}`}
                onClick={() => {
                  store.setSelectedModelId(m.id);
                  onClose();
                }}
              >
                <span className="composer-tier-option-main is-model-row">
                  <ModelVendorIcon
                    modelId={m.id}
                    provider={m.provider}
                    displayName={m.displayName}
                    size={16}
                  />
                  <strong>{m.displayName}</strong>
                </span>
                {selected ? <IconCheck size={14} /> : null}
              </button>
            );
          })}
        </div>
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
                      className={`ctx-agent-pill${active ? ' active' : ''}`}
                      onClick={() => onSelectAgent(ag.id)}
                    >
                      <span>{ag.id === 'osmat' ? t.osmatDefault : ag.label}</span>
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
                    className={`composer-tier-option${selected ? ' selected' : ''}`}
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

          {magpiePlugin?.config.enabled ? (
            <div className="composer-adv-group">
              <span className="composer-tier-section-label">
                {locale === 'en' ? 'Magpie Account Pin' : 'Magpie 账号指定 (X-Magpie-Account)'}
              </span>
              <div className="ctx-agent-chips">
                <button
                  type="button"
                  className={`ctx-agent-pill${!magpiePlugin.config.pinnedAccount ? ' active' : ''}`}
                  onClick={() => void magpiePlugin.saveConfig({ pinnedAccount: '' })}
                >
                  <span>{locale === 'en' ? 'Auto Route' : '网关自动路由'}</span>
                </button>
                {(magpiePlugin.dashboard?.accounts ?? []).slice(0, 6).map((acc) => {
                  const pinned = magpiePlugin.config.pinnedAccount === acc.id || magpiePlugin.config.pinnedAccount === acc.label;
                  return (
                    <button
                      key={acc.id}
                      type="button"
                      className={`ctx-agent-pill${pinned ? ' active' : ''}`}
                      onClick={() => void magpiePlugin.saveConfig({ pinnedAccount: acc.id })}
                    >
                      <span>{acc.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </details>
    </div>,
    document.body,
  );
}
