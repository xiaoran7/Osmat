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
import { triggerTactileFeedback, useHoverIntent } from '../utils/interactionPhysics';
import { syncDesktopWindowTheme } from '../utils/tauriHostBridge';
import { useBottomSheetPhysics } from '../utils/useBottomSheetPhysics';
import { DetailHelpToggletip } from './DetailHelpTip';
import { IconChevronRight, IconClose, IconMoon, IconSun } from './Icons';

export type OsmatThemeMode = 'light' | 'dark' | 'system';

interface AndroidBridgeWindow extends Window {
  OsmatAndroidBridge?: {
    setSystemBarTheme?: (isDark: boolean) => void;
    performHaptic?: (kind: string) => void;
  };
}

const triggerControlHaptic = (kind: 'tick' | 'confirm' = 'tick'): void => triggerTactileFeedback(kind);

export function readStoredOsmatTheme(): OsmatThemeMode {
  if (typeof window === 'undefined') return 'light';
  try {
    const q = new URLSearchParams(window.location.search).get('theme');
    if (q === 'light' || q === 'dark' || q === 'system') {
      localStorage.setItem('osmat-theme', q);
      return q;
    }
    const raw = localStorage.getItem('osmat-theme');
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch { /* ignore */ }
  return 'light';
}

export function resolveOsmatTheme(mode: OsmatThemeMode): 'light' | 'dark' {
  if (mode === 'light' || mode === 'dark') return mode;
  if (typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

export function applyOsmatTheme(mode: OsmatThemeMode): 'light' | 'dark' {
  const resolved = resolveOsmatTheme(mode);
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = resolved;
    const meta = document.querySelector('meta[name="color-scheme"]') as HTMLMetaElement | null;
    if (meta) meta.content = mode === 'system' ? 'light dark' : resolved;
  }
  if (typeof window !== 'undefined') {
    try { localStorage.setItem('osmat-theme', mode); } catch { /* ignore */ }
    try { (window as AndroidBridgeWindow).OsmatAndroidBridge?.setSystemBarTheme?.(resolved === 'dark'); } catch { /* ignore */ }
    void syncDesktopWindowTheme(resolved === 'dark');
  }
  return resolved;
}

/* ==========================================================================
   0. Global Overlay Back-Stack (Android Hardware Back closes top BottomSheet)
   ========================================================================== */
const overlayBackStack: Array<() => void> = [];

export function registerOverlayBackHandler(onClose: () => void): () => void {
  overlayBackStack.push(onClose);
  return () => {
    const idx = overlayBackStack.lastIndexOf(onClose);
    if (idx !== -1) overlayBackStack.splice(idx, 1);
  };
}

export function hasActiveOverlayBack(): boolean {
  return overlayBackStack.length > 0;
}

export function consumeTopOverlayBack(): boolean {
  const top = overlayBackStack.at(-1);
  if (!top) return false;
  top();
  return true;
}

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
  mode = 'radio',
  idPrefix,
}: {
  ariaLabel: string;
  options: ReadonlyArray<SegmentOption<T>>;
  value: T;
  onChange: (next: T) => void;
  compact?: boolean;
  scrollable?: boolean;
  mode?: 'radio' | 'tab';
  idPrefix?: string;
}) {
  const generatedId = useId().replace(/:/g, '');
  const baseId = idPrefix ?? generatedId;
  const isTabMode = mode === 'tab';
  const itemId = (val: T) => `${baseId}-${isTabMode ? 'tab' : 'seg'}-${val}`;

  const handleKeyDown = (idx: number, e: ReactKeyboardEvent<HTMLButtonElement>) => {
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
      className={`ht-seg-track${compact ? ' is-compact' : ''}${isScrollable ? ' is-scrollable' : ''}`}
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
            tabIndex={selected ? 0 : -1}
            className={`ht-seg-btn${selected ? ' active' : ''}`}
            onClick={() => {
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

export function BottomSheet({
  open,
  onClose,
  title,
  subtitle,
  panelClassName,
  fixedTop,
  children,
}: BottomSheetProps) {
  const titleId = useId().replace(/:/g, '');
  const panelRef = useRef<HTMLDivElement | null>(null);
  const backdropPointerDownRef = useRef<boolean>(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const isMobileSheetViewport =
    typeof window !== 'undefined' &&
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
          <button type="button" className="ht-sheet-close" aria-label="关闭面板" onClick={onClose}>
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
export function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="ht-section" aria-label={title}>
      <h2 className="ht-section-label">{title}</h2>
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
}: {
  icon?: ReactNode;
  title: string;
  detail?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="ht-row ht-row-interactive ht-row-host">
      <button type="button" role="switch" aria-checked={checked} aria-label={title} className="ht-row-stretch-btn" onClick={() => { triggerTactileFeedback('tick'); onChange(!checked); }} />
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

export interface FieldErrorIdsOptions {
  idPrefix?: string;
  hintId?: string;
  errorId?: string;
  hasHint?: boolean;
  hasError?: boolean;
  extraDescribedBy?: string;
}

export interface FieldErrorIdsResult {
  hintId: string;
  errorId: string;
  inputProps: {
    'aria-invalid'?: true;
    'aria-describedby'?: string;
  };
}

export function useFieldErrorIds(options: FieldErrorIdsOptions = {}): FieldErrorIdsResult {
  const generatedId = useId().replace(/:/g, '');
  const baseId = options.idPrefix ?? generatedId;
  const hintId = options.hintId ?? `${baseId}-hint`;
  const errorId = options.errorId ?? `${baseId}-error`;
  const describedByParts: string[] = [];
  if (options.hasHint) describedByParts.push(hintId);
  if (options.hasError) describedByParts.push(errorId);
  if (options.extraDescribedBy?.trim()) describedByParts.push(options.extraDescribedBy.trim());
  const describedBy = describedByParts.length > 0 ? describedByParts.join(' ') : undefined;
  return {
    hintId,
    errorId,
    inputProps: {
      ...(options.hasError ? { 'aria-invalid': true as const } : {}),
      ...(describedBy ? { 'aria-describedby': describedBy } : {}),
    },
  };
}

export function FormFieldHint({
  id,
  children,
  className,
}: {
  id: string;
  children?: ReactNode;
  className?: string;
}) {
  if (children === undefined || children === null || children === '') return null;
  return (
    <p id={id} className={className ? `osmat-field-hint ${className}` : 'osmat-field-hint'}>
      {children}
    </p>
  );
}

export function FormFieldError({
  id,
  message,
  className,
}: {
  id: string;
  message?: string | null;
  className?: string;
}) {
  if (!message) return null;
  return (
    <p id={id} role="alert" className={className ? `osmat-auth-alert is-error ${className}` : 'osmat-auth-alert is-error'}>
      {message}
    </p>
  );
}

export function SettingsFieldRow({
  title,
  detail,
  hint,
  error,
  hintId: externalHintId,
  errorId: externalErrorId,
  children,
}: {
  title: string;
  detail?: string;
  hint?: ReactNode;
  error?: string | null;
  hintId?: string;
  errorId?: string;
  children: ReactNode | ((field: FieldErrorIdsResult) => ReactNode);
}) {
  const hasHint = hint !== undefined && hint !== null && hint !== '';
  const hasError = Boolean(error);
  const field = useFieldErrorIds({
    hasHint,
    hasError,
    ...(externalHintId ? { hintId: externalHintId } : {}),
    ...(externalErrorId ? { errorId: externalErrorId } : {}),
  });
  return (
    <div className="ht-field-row">
      <div className="ht-field-head">
        <span className="ht-row-title">{title}</span>
        {detail && <DetailHelpToggletip title={title} detail={detail} />}
      </div>
      {typeof children === 'function' ? children(field) : children}
      <FormFieldHint id={field.hintId}>{hint}</FormFieldHint>
      <FormFieldError id={field.errorId} message={error} />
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
  const { open, scheduleOpen, scheduleClose, openImmediately, closeImmediately, toggleImmediately } =
    useHoverIntent({ openDelayMs: 150, closeDelayMs: 220 });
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
    const rect = pop.getBoundingClientRect();
    const vpW = window.visualViewport?.width ?? window.innerWidth;
    const gutter = 12;
    let delta = 0;
    if (rect.left < gutter) delta = gutter - rect.left;
    else if (rect.right > vpW - gutter) delta = vpW - gutter - rect.right;
    setShiftX(Math.round(delta));
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && e.target instanceof Node && !wrapRef.current.contains(e.target)) closeImmediately();
    };
    const unregisterBack = registerOverlayBackHandler(() => closeImmediately());
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      unregisterBack();
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [closeImmediately, open]);

  return (
    <span
      ref={wrapRef}
      className="helptip-inline-wrap"
      onPointerEnter={(e) => { if (e.pointerType !== 'touch') scheduleOpen(); }}
      onPointerLeave={(e) => { if (e.pointerType !== 'touch') scheduleClose(); }}
    >
      <button
        type="button"
        className="helptip-trigger"
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? tipId : undefined}
        onFocus={openImmediately}
        onBlur={scheduleClose}
        onClick={(e) => { e.stopPropagation(); toggleImmediately(); }}
      >
        ?
      </button>
      {open ? (
        <span
          ref={popRef}
          id={tipId}
          role="tooltip"
          className="helptip-popover"
          style={shiftX !== 0 ? { transform: `translateX(calc(-50% + ${shiftX}px))` } : undefined}
          onPointerEnter={(e) => { if (e.pointerType !== 'touch') openImmediately(); }}
          onPointerLeave={(e) => { if (e.pointerType !== 'touch') scheduleClose(); }}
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
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    return registerOverlayBackHandler(() => {
      const dialog = dialogRef.current;
      if (dialog?.open) dialog.close();
      else onCloseRef.current();
    });
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const handleClose = () => onCloseRef.current();
    dialog.addEventListener('close', handleClose);

    let onPointerDown: ((event: PointerEvent) => void) | undefined;
    let onClick: ((event: MouseEvent) => void) | undefined;
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      let pointerDownOutside = false;
      const isOutside = (clientX: number, clientY: number) => {
        const rect = dialog.getBoundingClientRect();
        return (
          clientY < rect.top ||
          clientY > rect.top + rect.height ||
          clientX < rect.left ||
          clientX > rect.left + rect.width
        );
      };
      onPointerDown = (event: PointerEvent) => {
        pointerDownOutside = event.target === dialog && isOutside(event.clientX, event.clientY);
      };
      onClick = (event: MouseEvent) => {
        const shouldClose =
          pointerDownOutside && event.target === dialog && isOutside(event.clientX, event.clientY);
        pointerDownOutside = false;
        if (shouldClose) dialog.close();
      };
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('click', onClick);
    }

    return () => {
      dialog.removeEventListener('close', handleClose);
      if (onPointerDown) dialog.removeEventListener('pointerdown', onPointerDown);
      if (onClick) dialog.removeEventListener('click', onClick);
    };
  }, []);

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
            <h1 id={titleId} className="section-title" style={{ margin: 0 }}>{title}</h1>
            {subtitle ? <div className="muted-text">{subtitle}</div> : null}
          </div>
          <button type="button" className="remote-modal-close" onClick={() => dialogRef.current?.close()} aria-label="关闭弹窗">
            <IconClose size={15} />
          </button>
        </div>
        {children}
      </div>
    </dialog>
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
  return (
    <div>
      <SegmentedControl
        ariaLabel={ariaLabel}
        mode="tab"
        idPrefix={baseId}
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
    <button type="button" className="btn btn-compact" onClick={handleToggle} aria-label={resolved === 'dark' ? '切换到浅色外观' : '切换到深色外观'}>
      {resolved === 'dark' ? (<><IconSun size={15} /><span>浅色</span></>) : (<><IconMoon size={15} /><span>深色</span></>)}
    </button>
  );
}
