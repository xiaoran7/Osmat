import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { Minus, Plus, RotateCcw } from 'lucide-react';
import { useI18n } from '../i18n/messages';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import {
  RIGHT_SIDEBAR_DEFAULT_WIDTH, RIGHT_SIDEBAR_MAX_WIDTH, RIGHT_SIDEBAR_MIN_WIDTH,
} from '../state/useProductStoreAux';

export const LEFT_SIDEBAR_MIN_WIDTH = 248;
export const LEFT_SIDEBAR_DEFAULT_WIDTH = 280;
export const LEFT_SIDEBAR_MAX_WIDTH = 400;
export const SIDEBAR_RESIZE_CLICK_THRESHOLD_PX = 4;
export const SIDEBAR_RESIZE_STEP_PX = 32;

export function resolveEffectiveMaxWidth(
  side: 'left' | 'right',
  currentWidth: number,
  zoom: number,
  viewportWidth?: number,
): number {
  if (side !== 'right') return LEFT_SIDEBAR_MAX_WIDTH;
  const max = RIGHT_SIDEBAR_MAX_WIDTH;
  const vw = viewportWidth ?? (typeof window !== 'undefined' ? window.innerWidth : Number.NaN);
  if (!Number.isFinite(vw) || vw <= 0) return max;
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  // A narrower viewport must not snap a previously saved width on pointer-down or step click.
  return Math.min(max, Math.max(currentWidth, Math.floor(vw * 0.56 / safeZoom)));
}

export function SidebarResizer({ side, width, onResize }: {
  side: 'left' | 'right';
  width: number;
  onResize: (width: number) => void;
}) {
  const { locale } = useI18n();
  const [controlsOpen, setControlsOpen] = useState(false);
  const separatorRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{
    id: number;
    x: number;
    y: number;
    width: number;
    zoom: number;
    dragged: boolean;
    latestX: number;
    frame?: number;
  } | null>(null);

  const right = side === 'right';
  const direction = right ? -1 : 1;
  const min = right ? RIGHT_SIDEBAR_MIN_WIDTH : LEFT_SIDEBAR_MIN_WIDTH;
  const defaultWidth = right ? RIGHT_SIDEBAR_DEFAULT_WIDTH : LEFT_SIDEBAR_DEFAULT_WIDTH;
  const max = right ? RIGHT_SIDEBAR_MAX_WIDTH : LEFT_SIDEBAR_MAX_WIDTH;
  const effectiveMax = resolveEffectiveMaxWidth(side, width, getActiveCssZoom());

  const isEn = locale === 'en';
  const label = right
    ? (isEn ? 'Resize context sidebar' : '调整右侧栏宽度')
    : (isEn ? 'Resize sidebar' : '调整侧栏宽度');
  const groupLabel = right
    ? (isEn ? 'Context sidebar width controls' : '右侧栏宽度控制')
    : (isEn ? 'Sidebar width controls' : '侧栏宽度控制');
  const narrowerLabel = right
    ? (isEn ? 'Narrower context sidebar' : '收窄右侧栏')
    : (isEn ? 'Narrower sidebar' : '收窄侧栏');
  const resetLabel = right
    ? (isEn ? 'Reset context sidebar width' : '恢复右侧栏默认宽度')
    : (isEn ? 'Reset sidebar width' : '恢复侧栏默认宽度');
  const widerLabel = right
    ? (isEn ? 'Wider context sidebar' : '加宽右侧栏')
    : (isEn ? 'Wider sidebar' : '加宽侧栏');

  useEffect(() => {
    if (!controlsOpen || typeof document === 'undefined') return;
    const onOutsidePointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (separatorRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setControlsOpen(false);
    };
    const onDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      const focusInsidePopover = Boolean(
        typeof document.activeElement !== 'undefined' && popoverRef.current?.contains(document.activeElement),
      );
      setControlsOpen(false);
      if (focusInsidePopover) separatorRef.current?.focus();
    };
    document.addEventListener('pointerdown', onOutsidePointerDown);
    document.addEventListener('keydown', onDocumentKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onOutsidePointerDown);
      document.removeEventListener('keydown', onDocumentKeyDown);
    };
  }, [controlsOpen]);

  const endDrag = () => {
    if (drag.current?.frame !== undefined) cancelAnimationFrame(drag.current.frame);
    drag.current = null;
  };
  useEffect(() => endDrag, []);

  const previewWidth = (start: NonNullable<typeof drag.current>, clientX: number, parent: HTMLElement) => {
    const delta = direction * (clientX - start.x) / start.zoom;
    const limit = resolveEffectiveMaxWidth(side, start.width, start.zoom);
    const next = Math.max(min, Math.min(limit, Math.round(start.width + delta)));
    if (parent.style.width !== `${next}px`) parent.style.width = `${next}px`;
    return next;
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || event.pointerId !== start.id) return;
    if (!start.dragged) {
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) <= SIDEBAR_RESIZE_CLICK_THRESHOLD_PX) return;
      start.dragged = true;
      setControlsOpen(false);
    }
    start.latestX = event.clientX;
    if (start.frame !== undefined) return;
    const parent = event.currentTarget.parentElement!;
    start.frame = requestAnimationFrame(() => {
      start.frame = undefined;
      previewWidth(start, start.latestX, parent);
    });
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || event.pointerId !== start.id) return;
    endDrag();
    const distance = Math.hypot(event.clientX - start.x, event.clientY - start.y);
    const dragged = start.dragged || distance > SIDEBAR_RESIZE_CLICK_THRESHOLD_PX;
    if (!dragged) {
      setControlsOpen(open => !open);
      return;
    }
    const next = previewWidth(start, event.clientX, event.currentTarget.parentElement!);
    setControlsOpen(false);
    onResize(next);
  };

  const stepWidth = (delta: number) => {
    const limit = resolveEffectiveMaxWidth(side, width, getActiveCssZoom());
    const next = Math.max(min, Math.min(limit, Math.round(width + delta)));
    onResize(next);
  };

  return (
    <>
      <div
        ref={separatorRef}
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        className={`${right ? 'context-sidebar-resizer' : 'remote-sidebar-resizer'}${controlsOpen ? ' is-controls-open' : ''}`}
        aria-label={label}
        aria-controls={right ? 'osmat-context-sidebar' : 'osmat-remote-sidebar'}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={width}
        title={isEn ? 'Drag to resize, click for width controls, double-click to reset' : '拖动调整宽度，点击展开宽度控制，双击恢复默认宽度'}
        onPointerDown={event => {
          if (event.button !== 0 || !event.isPrimary || drag.current) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = {
            id: event.pointerId,
            x: event.clientX,
            latestX: event.clientX,
            y: event.clientY,
            width,
            zoom: getActiveCssZoom(),
            dragged: false,
          };
        }}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onLostPointerCapture={event => {
          const start = drag.current;
          if (!start || start.id !== event.pointerId) return;
          endDrag();
          if (start.dragged) event.currentTarget.parentElement!.style.width = `${width}px`;
        }}
        onDoubleClick={() => {
          setControlsOpen(false);
          onResize(defaultWidth);
        }}
        onKeyDown={event => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          const delta = direction * (event.key === 'ArrowLeft' ? -16 : 16);
          onResize(Math.max(min, Math.min(max, width + delta)));
        }}
      />
      {controlsOpen ? (
        <div
          ref={popoverRef}
          role="group"
          aria-label={groupLabel}
          className={`sidebar-resizer-popover ${right ? 'is-right' : 'is-left'}`}
        >
          <button
            type="button"
            className="sidebar-resizer-step-btn"
            aria-label={narrowerLabel}
            title={narrowerLabel}
            disabled={width <= min}
            onClick={() => stepWidth(-SIDEBAR_RESIZE_STEP_PX)}
          >
            <Minus size={14} strokeWidth={2} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="sidebar-resizer-step-btn"
            aria-label={resetLabel}
            title={resetLabel}
            disabled={width === defaultWidth}
            onClick={() => onResize(defaultWidth)}
          >
            <RotateCcw size={13} strokeWidth={2} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="sidebar-resizer-step-btn"
            aria-label={widerLabel}
            title={widerLabel}
            disabled={width >= effectiveMax}
            onClick={() => stepWidth(SIDEBAR_RESIZE_STEP_PX)}
          >
            <Plus size={14} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </>
  );
}
