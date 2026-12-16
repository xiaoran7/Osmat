/**
 * Osmat v2.5.0 — Viewport-Aware Model & Preferences Popover (`ComposerModelPopover.tsx`).
 * - Portaled to `document.body` with live visualViewport clamping so it NEVER clips past
 *   mobile (320px–390px) right/left edges, NEVER overlaps the trigger pill, and stays scrollable
 *   above the virtual keyboard when `更多偏好` is expanded.
 * Author: Tanner
 */
import { useCallback, useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { ModelStrengthProfile } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore } from '../types/product';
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
  triggerRect: { left: number; top: number; width: number; right?: number } | null;
  cardRect: { left: number; top: number; width: number; right?: number } | null;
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
  const top = (input.isMobile || centered) && card ? card.top : trigger.top;
  const viewportBottom = viewportTop + input.vpH / z;
  const constrained = top - viewportTop - 64 - gap < 136;
  const anchorTop = constrained ? viewportBottom : Math.min(top, viewportBottom);
  const availAbove = Math.floor(anchorTop - viewportTop - (constrained ? VIEWPORT_GUTTER : 64) - gap);
  const maxHeight = Math.min(520, Math.max(0, availAbove));
  const bottom = Math.max(VIEWPORT_GUTTER, Math.round(windowInnerH - anchorTop + gap));

  if ((input.isMobile || vpW <= 700) && !centered) {
    return {
      left: VIEWPORT_GUTTER,
      right: VIEWPORT_GUTTER,
      bottom,
      width: 'auto',
      maxHeight,
    };
  }

  const width = Math.min(input.desiredDesktopWidth ?? 320, Math.floor(vpW - VIEWPORT_GUTTER * 2));
  const idealLeft = centered
    ? trigger.left + (trigger.width - width) / 2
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
  const boxStyle = useComposerPopoverStyle({ anchorRef, composerCardRef, isMobile });

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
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
                className="composer-tier-option"
                aria-pressed={selected}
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
    </div>,
    document.body,
  );
}
