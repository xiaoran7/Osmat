/**
 * Osmat v2.3.0 — Hermes-Twin Modern Minimalist Primitives (`Primitives.tsx`).
 * Includes:
 * - Theme sync (`applyOsmatTheme`)
 * - `SegmentedControl<T>` (recessed pill track + raised thumb)
 * - `ModernSwitch` (smooth pill switch)
 * - `BottomSheet` (mobile swipe-down bottom sheet with pill handle + desktop centered sheet)
 * - Grouped Settings primitives (`SettingsSection`, `SettingsNavRow`, `SettingsSwitchRow`, `SettingsFieldRow`, `SettingsInfoRow`)
 * - `HelpTip`, `ModalDialog`, `ZeroShiftTabs`, `ThemeToggleButton`
 * Author: Tanner
 */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n/messages';
import { triggerTactileFeedback } from '../utils/interactionPhysics';
import {
  consumeTopOverlayBack,
  hasActiveOverlayBack,
  isTopOverlayNativeDialog,
  registerOverlayBackHandler,
  type OverlayBackKind,
} from '../utils/overlayBackStack';
import {
  applyOsmatTheme,
  readStoredOsmatTheme,
  resolveOsmatTheme,
  type OsmatThemeMode,
} from '../utils/osmatTheme';
import { getActiveCssZoom } from '../utils/tauriHostBridge';
import { useBottomSheetPhysics } from '../utils/useBottomSheetPhysics';
import { useNativeModalDialog } from '../utils/useNativeModalDialog';
import { DetailHelpToggletip } from './DetailHelpTip';
import { useHoverTooltip } from './HoverTooltip';
import { IconChevronRight, IconClose, IconMoon, IconSun } from './Icons';

export { applyOsmatTheme, readStoredOsmatTheme, resolveOsmatTheme, type OsmatThemeMode };

const triggerControlHaptic = (kind: 'tick' | 'confirm' = 'tick'): void => triggerTactileFeedback(kind);

/* ==========================================================================
   0. Global Overlay Back-Stack (re-exported from utils/overlayBackStack)
   ========================================================================== */
export {
  consumeTopOverlayBack,
  hasActiveOverlayBack,
  isTopOverlayNativeDialog,
  registerOverlayBackHandler,
  type OverlayBackKind,
};

/* ==========================================================================
   1. Hermes-Twin `SegmentedControl<T>` (Recessed Pill Track + Raised Thumb)
   ========================================================================== */
export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
  badge?: string;
}

export function SegmentedControl<T extends string>({
  ariaLabel,
  options,
  value,
  onChange,
  compact = false,
  scrollable,
  wrapOnMobile = false,
  mode = 'radio',
  idPrefix,
  panelId,
  disabled = false,
}: {
  ariaLabel: string;
  options: ReadonlyArray<SegmentOption<T>>;
  value: T;
  onChange: (next: T) => void;
  compact?: boolean;
  scrollable?: boolean;
  wrapOnMobile?: boolean;
  mode?: 'radio' | 'tab';
  idPrefix?: string;
  panelId?: (value: T) => string;
  disabled?: boolean;
}) {
  const generatedId = useId().replace(/:/g, '');
  const baseId = idPrefix ?? generatedId;
  const isTabMode = mode === 'tab';
  const itemId = (val: T) => `${baseId}-${isTabMode ? 'tab' : 'seg'}-${val}`;

  const handleKeyDown = (idx: number, e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % options.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + options.length) % options.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = options.length - 1;
    if (nextIdx < 0) return;
    const next = options[nextIdx];
    if (next) {
      e.preventDefault();
      triggerControlHaptic('tick');
      onChange(next.value);
      document.getElementById(itemId(next.value))?.focus();
    }
  };

  const isScrollable = scrollable ?? options.length >= 4;
  return (
    <div
      role={isTabMode ? 'tablist' : 'radiogroup'}
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      className={`ht-seg-track${compact ? ' is-compact' : ''}${isScrollable ? ' is-scrollable' : ''}${wrapOnMobile ? ' is-mobile-wrap' : ''}`}
    >
      {options.map((opt, idx) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            id={itemId(opt.value)}
            type="button"
            role={isTabMode ? 'tab' : 'radio'}
            aria-checked={isTabMode ? undefined : selected}
            aria-selected={isTabMode ? selected : undefined}
            aria-controls={panelId?.(opt.value)}
            disabled={disabled}
            tabIndex={selected ? 0 : -1}
            className={`ht-seg-btn${selected ? ' active' : ''}`}
            onClick={() => {
              if (disabled) return;
              if (!selected) triggerControlHaptic('tick');
              onChange(opt.value);
            }}
            onKeyDown={(e) => handleKeyDown(idx, e)}
          >
            {opt.icon ? <span className="ht-seg-icon">{opt.icon}</span> : null}
            <span className="ht-seg-label">{opt.label}</span>
            {opt.badge ? <span className="ht-seg-badge tabular">{opt.badge}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

/* ==========================================================================
   2. Hermes-Twin `ModernSwitch`
   ========================================================================== */
export function ModernSwitch({
  checked,
  onChange,
  disabled = false,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      className={`ht-switch${checked ? ' is-checked' : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) {
          triggerControlHaptic('tick');
          onChange(!checked);
        }
      }}
    >
      <span className="ht-switch-thumb" aria-hidden="true" />
    </button>
  );
}

/* ==========================================================================
   3. Hermes-Twin `BottomSheet` (Mobile Swipe-Down Sheet + Desktop Modal)
   ========================================================================== */
export interface BottomSheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  panelClassName?: string;
  fixedTop?: ReactNode;
  children: ReactNode;
}

const SHEET_FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getSheetFocusableElements(panel: HTMLElement): HTMLElement[] {
  if (typeof panel.querySelectorAll !== 'function') return [];
  const nodes = panel.querySelectorAll(SHEET_FOCUSABLE_SELECTOR);
  const result: HTMLElement[] = [];
  for (const node of nodes) {
    if (
      typeof HTMLElement !== 'undefined' &&
      node instanceof HTMLElement &&
      !node.hasAttribute?.('hidden') &&
      node.getAttribute?.('aria-hidden') !== 'true'
    ) {
      result.push(node);
    }
  }
  return result;
}

export function BottomSheet({
  open,
  onClose,
  title,
  subtitle,
  panelClassName,
  fixedTop,
  children,
}: BottomSheetProps) {
  const { t } = useI18n();
  const titleId = useId().replace(/:/g, '');
  const panelRef = useRef<HTMLDivElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const backdropPointerDownRef = useRef<boolean>(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const isMobileSheetViewport =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    (window.matchMedia('(max-width: 700px)').matches || window.matchMedia('(pointer: coarse)').matches);

  const { dragBind } = useBottomSheetPhysics({
    open,
    enabled: isMobileSheetViewport,
    panelRef,
    onDismiss: () => onCloseRef.current(),
  });

  useEffect(() => {
    if (!open) return;
    return registerOverlayBackHandler(() => onCloseRef.current());
  }, [open]);

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const active = document.activeElement;
    prevFocusRef.current =
      typeof HTMLElement !== 'undefined' && active instanceof HTMLElement ? active : null;

    const focusSheet = () => {
      const panel = panelRef.current;
      if (!panel || !panel.isConnected) return;
      const currentActive = document.activeElement;
      if (currentActive !== panel && panel.contains?.(currentActive as Node | null)) return;
      const target = getSheetFocusableElements(panel)[0] ?? panel;
      target.focus?.({ preventScroll: true });
    };

    let rafId: number | null = null;
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        focusSheet();
      });
    } else {
      focusSheet();
    }

    return () => {
      if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
      const restore = prevFocusRef.current;
      prevFocusRef.current = null;
      if (restore?.isConnected && typeof restore.focus === 'function') {
        restore.focus({ preventScroll: true });
      }
    };
  }, [open]);

  const handlePanelKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    const panel = panelRef.current;
    if (!panel) return;
    const focusables = getSheetFocusableElements(panel);
    if (focusables.length === 0) {
      e.preventDefault();
      panel.focus?.({ preventScroll: true });
      return;
    }
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (e.shiftKey) {
      if (active === first || active === panel || !panel.contains?.(active as Node | null)) {
        e.preventDefault();
        last.focus({ preventScroll: true });
      }
    } else if (active === last || !panel.contains?.(active as Node | null)) {
      e.preventDefault();
      first.focus({ preventScroll: true });
    }
  };

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="ht-sheet-backdrop"
      onPointerDown={(e) => {
        backdropPointerDownRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (backdropPointerDownRef.current && e.target === e.currentTarget) onClose();
        backdropPointerDownRef.current = false;
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={handlePanelKeyDown}
        className={`ht-sheet-panel${panelClassName ? ` ${panelClassName}` : ''}`}
      >
        <div className="ht-sheet-drag-zone" {...dragBind}>
          <span className="ht-sheet-handle" aria-hidden="true" />
        </div>
        <div className="ht-sheet-header" {...dragBind}>
          <div className="ht-sheet-titles">
            <h2 id={titleId}>{title}</h2>
            {subtitle ? <p>{subtitle}</p> : null}
          </div>
          <button type="button" className="ht-sheet-close" aria-label={t.closeSheetAria} onClick={onClose}>
            <IconClose size={15} />
          </button>
        </div>
        {fixedTop ? <div className="ht-sheet-fixed-top">{fixedTop}</div> : null}
        <div className="ht-sheet-body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

/* ==========================================================================
   4. Hermes-Twin Grouped Settings Primitives (`Section`, `NavRow`, `Field`)
   ========================================================================== */
export function SettingsSection({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="ht-section" aria-label={title}>
      {title && <h2 className="ht-section-label">{title}</h2>}
      <div className="ht-section-card">{children}</div>
    </section>
  );
}

export function SettingsDivider({ hidden = false }: { hidden?: boolean }) {
  if (hidden) return null;
  return <div className="ht-divider" aria-hidden="true" />;
}

export function SettingsNavRow({
  icon,
  title,
  detail,
  value,
  badgeTone,
  onClick,
}: {
  icon?: ReactNode;
  title: string;
  detail?: string;
  value?: string;
  badgeTone?: 'ok' | 'warn' | 'muted';
  onClick: () => void;
}) {
  return (
    <div className="ht-row ht-row-interactive ht-row-host">
      <button type="button" className="ht-row-stretch-btn" onClick={onClick} aria-label={title} />
      {icon ? <span className="ht-icon-tile">{icon}</span> : null}
      <span className="ht-row-main">
        <span className="ht-row-title">{title}</span>
      </span>
      <span className="ht-row-end">
        {value ? (
          <span className={`ht-row-value${badgeTone ? ` tone-${badgeTone}` : ''}`}>{value}</span>
        ) : null}
        {detail && <DetailHelpToggletip title={title} detail={detail} />}
        <IconChevronRight size={15} />
      </span>
    </div>
  );
}

export function SettingsSwitchRow({
  icon,
  title,
  detail,
  checked,
  onChange,
  disabled = false,
}: {
  icon?: ReactNode;
  title: string;
  detail?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className={`ht-row ht-row-interactive ht-row-host${disabled ? ' ht-row-disabled' : ''}`}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={title}
        disabled={disabled}
        className="ht-row-stretch-btn"
        onClick={() => {
          if (disabled) return;
          triggerTactileFeedback('tick');
          onChange(!checked);
        }}
      />
      {icon ? <span className="ht-icon-tile">{icon}</span> : null}
      <span className="ht-row-main">
        <span className="ht-row-title">{title}</span>
      </span>
      {detail && <DetailHelpToggletip title={title} detail={detail} />}
      <span className="ht-switch-visual" aria-hidden="true">
        <span className={`ht-switch${checked ? ' is-checked' : ''}`}>
          <span className="ht-switch-thumb" />
        </span>
      </span>
    </div>
  );
}

export function SettingsFieldRow({
  title,
  detail,
  descriptionId,
  error,
  errorId,
  children,
}: {
  title: string;
  detail?: string;
  descriptionId?: string;
  error?: string;
  errorId?: string;
  children: ReactNode;
}) {
  return (
    <div className="ht-field-row">
      <div className="ht-field-head">
        <span className="ht-row-title">{title}</span>
        {detail && <DetailHelpToggletip title={title} detail={detail} />}
      </div>
      {detail && descriptionId ? (
        <span id={descriptionId} className="visually-hidden">{detail}</span>
      ) : null}
      {children}
      {error ? (
        <span id={errorId} role="alert" className="muted-text" style={{ color: 'var(--danger-ink)', fontSize: 12 }}>
          {error}
        </span>
      ) : null}
    </div>
  );
}

export function SettingsInfoRow({ title, value }: { title: string; value: string }) {
  return (
    <div className="ht-row">
      <span className="ht-row-main">
        <span className="ht-row-title">{title}</span>
      </span>
      <span className="ht-row-value tabular">{value}</span>
    </div>
  );
}

/* ==========================================================================
   5. HelpTip, ModalDialog, ZeroShiftTabs & ThemeToggleButton
   ========================================================================== */
export function HelpTip({ label, content }: { id?: string; label: string; content: ReactNode }) {
  const { open, triggerProps, tooltipProps, closeImmediately, toggle } =
    useHoverTooltip({ openDelayMs: 150, closeDelayMs: 220 });
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const popRef = useRef<HTMLSpanElement | null>(null);
  const [shiftX, setShiftX] = useState<number>(0);
  const tipId = useId();

  useLayoutEffect(() => {
    if (!open) {
      setShiftX(0);
      return;
    }
    const pop = popRef.current;
    if (!pop || typeof window === 'undefined') return;
    const rawZoom = getActiveCssZoom();
    const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
    const rect = pop.getBoundingClientRect();
    const left = rect.left / zoom;
    const right = rect.right / zoom;
    const vpW = (window.visualViewport?.width ?? window.innerWidth) / zoom;
    const gutter = 12;
    let delta = 0;
    if (left < gutter) delta = gutter - left;
    else if (right > vpW - gutter) delta = vpW - gutter - right;
    setShiftX(Math.round(delta));
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && e.target instanceof Node && !wrapRef.current.contains(e.target)) {
        closeImmediately();
      }
    };
    const onScroll = (event: Event) => {
      const target = event.target;
      const popEl = popRef.current;
      if (
        popEl &&
        target &&
        (target === popEl || (typeof target === 'object' && 'nodeType' in target && popEl.contains(target as Node)))
      ) {
        return;
      }
      closeImmediately();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('pointerdown', onPointerDown);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', closeImmediately);
    }
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('pointerdown', onPointerDown);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('scroll', onScroll, true);
        window.removeEventListener('resize', closeImmediately);
      }
    };
  }, [closeImmediately, open]);

  return (
    <span ref={wrapRef} className="helptip-inline-wrap">
      <button
        type="button"
        className="helptip-trigger"
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? tipId : undefined}
        {...triggerProps}
        onClick={(e) => { e.stopPropagation(); toggle(); }}
      >
        ?
      </button>
      {open ? (
        <span
          ref={popRef}
          id={tipId}
          className="helptip-popover"
          style={shiftX !== 0 ? { transform: `translateX(calc(-50% + ${shiftX}px))` } : undefined}
          {...tooltipProps}
        >
          {content}
        </span>
      ) : null}
    </span>
  );
}

export function ModalDialog({
  open,
  onClose,
  titleId,
  title,
  subtitle,
  children,
}: {
  open: boolean;
  onClose: () => void;
  titleId: string;
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  useNativeModalDialog(dialogRef, open, onClose);

  return (
    <dialog
      ref={dialogRef}
      className="osmat-dialog remote-modal-card"
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="dialog-inner">
        <div className="card-header-row" style={{ marginBottom: 0 }}>
          <div>
            <h2 id={titleId} className="section-title" style={{ margin: 0 }}>{title}</h2>
            {subtitle ? <div className="muted-text">{subtitle}</div> : null}
          </div>
          <button type="button" className="remote-modal-close" onClick={() => dialogRef.current?.close()} aria-label={t.closeDialogAria}>
            <IconClose size={15} />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

export function InlineErrorBanner({
  message,
  isEn,
  retrying = false,
  disabled = false,
  onRetry,
}: {
  message: string;
  isEn: boolean;
  retrying?: boolean;
  disabled?: boolean;
  onRetry: () => void;
}) {
  return (
    <div
      className="osmat-auth-alert is-error"
      role="alert"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
        flexWrap: 'wrap',
      }}
    >
      <span>{message}</span>
      <button
        type="button"
        className="btn btn-compact btn-subtle"
        disabled={retrying || disabled}
        onClick={onRetry}
      >
        {retrying ? (isEn ? 'Retrying…' : '重试中…') : (isEn ? 'Retry' : '重试')}
      </button>
    </div>
  );
}

export interface TabSpec<T extends string> {
  id: T;
  label: string;
  badge?: string;
}

export function ZeroShiftTabs<T extends string>({
  ariaLabel,
  tabs,
  activeTab,
  onSelect,
  minHeight = 460,
  children,
}: {
  ariaLabel: string;
  tabs: ReadonlyArray<TabSpec<T>>;
  activeTab: T;
  onSelect: (tab: T) => void;
  minHeight?: number;
  children: (tab: T) => ReactNode;
}) {
  const baseId = useId().replace(/:/g, '');
  const panelId = (id: T) => `${baseId}-panel-${id}`;
  return (
    <div>
      <SegmentedControl
        ariaLabel={ariaLabel}
        mode="tab"
        idPrefix={baseId}
        panelId={panelId}
        options={tabs.map((t) => ({ value: t.id, label: t.label, ...(t.badge ? { badge: t.badge } : {}) }))}
        value={activeTab}
        onChange={onSelect}
      />
      {tabs.map((tab) => {
        const selected = tab.id === activeTab;
        return (
          <div
            key={tab.id}
            role="tabpanel"
            id={panelId(tab.id)}
            aria-labelledby={`${baseId}-tab-${tab.id}`}
            hidden={!selected}
          >
            <div className="tabpanel-locked" style={{ minHeight: `${minHeight}px` }}>
              {children(tab.id)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function ThemeToggleButton() {
  const { t } = useI18n();
  const [resolved, setResolved] = useState<'light' | 'dark'>(() => resolveOsmatTheme(readStoredOsmatTheme()));

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setResolved(applyOsmatTheme(readStoredOsmatTheme()));
    media.addEventListener('change', sync);
    window.addEventListener('storage', sync);
    return () => {
      media.removeEventListener('change', sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  const handleToggle = () => {
    const current = document.documentElement.dataset.theme === 'dark' ? 'dark' : resolved;
    setResolved(applyOsmatTheme(current === 'dark' ? 'light' : 'dark'));
  };

  return (
    <button
      type="button"
      className="btn btn-compact"
      onClick={handleToggle}
      aria-label={resolved === 'dark' ? t.switchToLightAria : t.switchToDarkAria}
    >
      {resolved === 'dark' ? (
        <><IconSun size={15} /><span>{t.themeLightShort}</span></>
      ) : (
        <><IconMoon size={15} /><span>{t.themeDarkShort}</span></>
      )}
    </button>
  );
}
