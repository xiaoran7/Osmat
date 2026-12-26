import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import { registerOverlayBackHandler } from './Primitives';

export interface CdsSelectOption {
  value: string;
  label: string;
  badge?: string;
  description?: string;
  icon?: ReactNode;
}

export interface CdsSelectProps {
  value: string;
  options: ReadonlyArray<CdsSelectOption>;
  onChange: (val: string) => void;
  label: string;
  variant?: 'compact' | 'field';
  placement?: 'top' | 'bottom';
  disabled?: boolean;
  leadingIcon?: ReactNode;
  matchTriggerWidth?: boolean;
}

interface MenuCoords {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
}

const VIEWPORT_GUTTER = 12;
const MAX_MENU_WIDTH = 380;

function estimateOptionWidth(options: ReadonlyArray<CdsSelectOption>): number {
  let maxPx = 160;
  for (const opt of options) {
    let px = 44;
    for (const ch of opt.label) {
      px += ch.charCodeAt(0) > 255 ? 13.5 : 7.2;
    }
    if (opt.badge) px += 58;
    maxPx = Math.max(maxPx, px);
  }
  return Math.min(Math.round(maxPx), MAX_MENU_WIDTH);
}

/**
 * AgentHub-style accessible custom select combobox + viewport-clamped listbox popover.
 * Author: Tanner
 */
export function CdsSelect({
  value,
  options,
  onChange,
  label,
  variant = 'compact',
  placement = 'bottom',
  disabled = false,
  leadingIcon,
  matchTriggerWidth = false,
}: CdsSelectProps) {
  const [open, setOpen] = useState<boolean>(false);
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const [coords, setCoords] = useState<MenuCoords | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listId = useId().replace(/:/g, '');

  const selectedIndex = useMemo(
    () => options.findIndex((o) => o.value === value),
    [options, value]
  );
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : options[0];
  const effectiveActiveIndex = activeIndex >= 0 && activeIndex < options.length
    ? activeIndex
    : selectedIndex >= 0 ? selectedIndex : options.length > 0 ? 0 : -1;

  const measure = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn || typeof window === 'undefined') return;
    const z = getActiveCssZoom();
    const raw = btn.getBoundingClientRect();
    const rect = {
      left: raw.left / z,
      top: raw.top / z,
      bottom: raw.bottom / z,
      width: raw.width / z,
    };
    const vpW = (window.visualViewport?.width ?? window.innerWidth) / z;
    const vpH = (window.visualViewport?.height ?? window.innerHeight) / z;
    const winH = window.innerHeight / z;

    const estH = Math.min(options.length * 40 + 14, 300);
    const spaceBelow = vpH - rect.bottom - VIEWPORT_GUTTER - 6;
    const spaceAbove = rect.top - VIEWPORT_GUTTER - 6;

    const openAbove =
      placement === 'top'
        ? spaceAbove >= 120 || spaceAbove > spaceBelow
        : spaceBelow < Math.min(estH, 160) && spaceAbove > spaceBelow;

    const maxHeight = Math.max(120, Math.min(300, Math.floor(openAbove ? spaceAbove : spaceBelow)));
    const wantedW = matchTriggerWidth ? rect.width : Math.max(rect.width, estimateOptionWidth(options));
    const width = Math.min(wantedW, vpW - VIEWPORT_GUTTER * 2);
    const left = Math.max(VIEWPORT_GUTTER, Math.min(rect.left, vpW - width - VIEWPORT_GUTTER));

    const nextCoords = openAbove
      ? {
          left,
          bottom: Math.max(VIEWPORT_GUTTER, winH - rect.top + 6),
          width,
          maxHeight,
        }
      : {
          left,
          top: rect.bottom + 6,
          width,
          maxHeight,
        };
    setCoords((prev) =>
      prev &&
      prev.left === nextCoords.left &&
      prev.top === nextCoords.top &&
      prev.bottom === nextCoords.bottom &&
      prev.width === nextCoords.width &&
      prev.maxHeight === nextCoords.maxHeight
        ? prev
        : nextCoords,
    );
  }, [matchTriggerWidth, options, placement]);

  const closeMenu = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    setActiveIndex(-1);
    if (restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const openMenu = useCallback(() => {
    if (disabled || options.length === 0) return;
    measure();
    setOpen(true);
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0);
  }, [disabled, options.length, measure, selectedIndex]);

  const commitIndex = useCallback(
    (idx: number) => {
      const target = options[idx];
      if (!target) return;
      onChange(target.value);
      closeMenu(true);
    },
    [options, onChange, closeMenu]
  );

  useEffect(() => {
    if (!open) return;
    let rafId: number | null = null;
    const onReflow = (evt?: Event) => {
      if (evt?.type === 'scroll' && evt.target instanceof Node && menuRef.current?.contains(evt.target)) {
        return;
      }
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };
    window.addEventListener('resize', onReflow, { passive: true });
    window.addEventListener('scroll', onReflow, { capture: true, passive: true });
    window.visualViewport?.addEventListener('resize', onReflow);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onReflow, true);
      window.visualViewport?.removeEventListener('resize', onReflow);
    };
  }, [open, measure]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const node = event.target as Node | null;
      if (node && (triggerRef.current?.contains(node) || menuRef.current?.contains(node))) {
        return;
      }
      closeMenu(false);
    };
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
    };
    const unregisterBack = registerOverlayBackHandler(() => closeMenu(true));
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onWindowKeyDown, true);
    return () => {
      unregisterBack();
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onWindowKeyDown, true);
    };
  }, [open, closeMenu]);

  useLayoutEffect(() => {
    if (!open) return;
    if (effectiveActiveIndex < 0) { closeMenu(false); return; }
    if (effectiveActiveIndex !== activeIndex) setActiveIndex(effectiveActiveIndex);
    const el = menuRef.current?.querySelector<HTMLElement>(`[data-opt-idx="${effectiveActiveIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex, effectiveActiveIndex, closeMenu]);

  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (disabled || options.length === 0) return;
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
        event.preventDefault();
        openMenu();
      }
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % options.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + options.length) % options.length);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(options.length - 1);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      commitIndex(effectiveActiveIndex);
    } else if (event.key === 'Tab') {
      closeMenu(false);
    }
  };

  const activeDescendant =
    open && effectiveActiveIndex >= 0 ? `${listId}-opt-${effectiveActiveIndex}` : undefined;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={activeDescendant}
        aria-label={label}
        title={`${label}：${selectedOption?.label ?? ''}`}
        disabled={disabled || options.length === 0}
        className={`cds-select-trigger cds-select-${variant} ${open ? 'open' : ''}`}
        onClick={() => (open ? closeMenu(true) : openMenu())}
        onKeyDown={handleKeyDown}
      >
        <span className="cds-select-value">
          {leadingIcon ? (
            <span className="cds-select-icon-slot" aria-hidden="true">{leadingIcon}</span>
          ) : selectedOption?.icon ? (
            <span className="cds-select-icon-slot" aria-hidden="true">{selectedOption.icon}</span>
          ) : null}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{selectedOption?.label ?? ''}</span>
        </span>
        <svg
          className={`cds-select-chevron ${open ? 'open' : ''}`}
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>

      {open && coords && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={menuRef}
              id={listId}
              role="listbox"
              aria-label={label}
              tabIndex={-1}
              className="cds-select-menu"
              data-placement={coords.bottom !== undefined ? 'top' : 'bottom'}
              data-match-width={matchTriggerWidth ? 'true' : undefined}
              style={{
                left: `${coords.left}px`,
                width: `${coords.width}px`,
                maxHeight: `${coords.maxHeight}px`,
                ...(coords.bottom !== undefined
                  ? { bottom: `${coords.bottom}px`, top: 'auto' }
                  : { top: `${coords.top ?? 0}px`, bottom: 'auto' })
              }}
              onKeyDown={handleKeyDown}
            >
              {options.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isActive = idx === effectiveActiveIndex;
                return (
                  <button
                    key={`${opt.value}-${idx}`}
                    id={`${listId}-opt-${idx}`}
                    data-opt-idx={idx}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`cds-select-option ${isSelected ? 'selected' : ''} ${
                      isActive ? 'active' : ''
                    }`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => commitIndex(idx)}
                  >
                    <span className="cds-select-option-main">
                      <span className="cds-select-option-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                        {opt.icon ? <span className="cds-select-icon-slot" aria-hidden="true">{opt.icon}</span> : null}
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{opt.label}</span>
                      </span>
                      {opt.description ? (
                        <span className="cds-select-option-desc">{opt.description}</span>
                      ) : null}
                    </span>
                    {opt.badge ? (
                      <span className="cds-select-badge tabular">{opt.badge}</span>
                    ) : null}
                    {isSelected ? (
                      <svg
                        className="cds-select-check"
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    ) : null}
                  </button>
                );
              })}
            </div>,
            document.body
          )
        : null}
    </>
  );
}
