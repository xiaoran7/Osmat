/**
 * Osmat — Searchable, Localized Keyboard Shortcuts Cheatsheet Modal (`KeyboardShortcutsModal.tsx`).
 * Built with native <dialog> + registerOverlayBackHandler so Escape dismisses this modal before underlying panels.
 * Author: Tanner
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  detectShortcutPlatform,
  filterShortcutGroups,
  formatShortcutKeys,
  type ShortcutPlatform,
} from '../constants/keyboardShortcuts';
import { useI18n } from '../i18n/messages';
import { IconClose, IconKeyboard, IconSearch } from './Icons';
import { registerOverlayBackHandler } from './Primitives';

export interface KeyboardShortcutsModalProps {
  open: boolean;
  onClose: () => void;
  platform?: ShortcutPlatform;
  dovetEnabled?: boolean;
  hasLocalChat?: boolean;
}

export function KeyboardShortcutsModal({
  open,
  onClose,
  platform,
  dovetEnabled = true,
  hasLocalChat = true,
}: KeyboardShortcutsModalProps) {
  const { locale, t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [query, setQuery] = useState<string>('');
  const resolvedPlatform = useMemo(
    () => platform ?? detectShortcutPlatform(),
    [platform],
  );
  const filteredGroups = useMemo(
    () => filterShortcutGroups(query, { dovetEnabled, hasLocalChat }),
    [query, dovetEnabled, hasLocalChat],
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const handleClose = () => {
      dialog.returnValue = '';
      onCloseRef.current();
    };
    dialog.addEventListener('close', handleClose);

    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let onDown: ((e: PointerEvent) => void) | undefined;
    let onUp: ((e: PointerEvent) => void) | undefined;
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      onDown = (e: PointerEvent) => { pressedOutside = e.target === dialog && isOutside(e); };
      onUp = (e: PointerEvent) => { if (pressedOutside && isOutside(e)) dialog.close(); pressedOutside = false; };
      dialog.addEventListener('pointerdown', onDown);
      dialog.addEventListener('pointerup', onUp);
    }

    return () => {
      dialog.removeEventListener('close', handleClose);
      if (onDown) dialog.removeEventListener('pointerdown', onDown);
      if (onUp) dialog.removeEventListener('pointerup', onUp);
    };
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    return registerOverlayBackHandler(() => {
      const dialog = dialogRef.current;
      if (dialog?.open) dialog.close();
      else onCloseRef.current();
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    const raf = window.requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  const dismiss = () => {
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
    else onCloseRef.current();
  };

  return (
    <dialog
      ref={dialogRef}
      className="v2-dialog shortcuts-dialog"
      aria-labelledby="osmat-shortcuts-title"
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="shortcuts-header">
        <div className="shortcuts-title-wrap">
          <IconKeyboard size={17} className="shortcuts-title-icon" />
          <h2 id="osmat-shortcuts-title">{t.shortcutsTitle}</h2>
        </div>
        <button
          type="button"
          className="remote-modal-close"
          aria-label={t.shortcutsCloseAria}
          onClick={dismiss}
        >
          <IconClose size={15} />
        </button>
      </div>

      <div className="cmdk-search-row shortcuts-search-row">
        <IconSearch size={15} style={{ color: 'var(--remote-muted)', flexShrink: 0 }} />
        <input
          ref={inputRef}
          type="search"
          autoFocus
          placeholder={t.shortcutsSearchPlaceholder}
          aria-label={t.shortcutsSearchAria}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query ? (
          <button
            type="button"
            className="remote-search-clear"
            aria-label={t.shortcutsClearSearchAria}
            onClick={() => {
              setQuery('');
              inputRef.current?.focus({ preventScroll: true });
            }}
          >
            <IconClose size={12} />
          </button>
        ) : null}
      </div>

      <div className="shortcuts-body">
        {filteredGroups.length > 0 ? (
          filteredGroups.map(({ group, entries }) => (
            <section
              key={group.id}
              className="shortcuts-group"
              aria-labelledby={`osmat-shortcuts-grp-${group.id}`}
            >
              <h3 id={`osmat-shortcuts-grp-${group.id}`} className="shortcuts-group-title">
                {locale === 'en' ? group.label.en : group.label.zh}
              </h3>
              <ul className="shortcuts-list">
                {entries.map((entry) => (
                  <li key={entry.id} className="shortcuts-row">
                    <span className="shortcuts-label">
                      {locale === 'en' ? entry.label.en : entry.label.zh}
                    </span>
                    <span className="shortcuts-keys">
                      {entry.bindings.map((combo, comboIdx) => {
                        const tokens = formatShortcutKeys(combo, resolvedPlatform);
                        return (
                          <span key={`${entry.id}-${comboIdx}`} className="shortcuts-combo">
                            {comboIdx > 0 ? (
                              <span className="shortcut-or" aria-hidden="true">/</span>
                            ) : null}
                            {tokens.map((token, tokenIdx) => (
                              <span key={`${entry.id}-${comboIdx}-${tokenIdx}`} className="shortcuts-token-wrap">
                                {tokenIdx > 0 ? (
                                  <span className="shortcut-plus" aria-hidden="true">+</span>
                                ) : null}
                                <kbd className="shortcut-kbd">{token}</kbd>
                              </span>
                            ))}
                          </span>
                        );
                      })}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))
        ) : (
          <div className="muted-text shortcuts-empty" role="status">
            {t.shortcutsEmptyResult(query)}
          </div>
        )}
      </div>
    </dialog>
  );
}
