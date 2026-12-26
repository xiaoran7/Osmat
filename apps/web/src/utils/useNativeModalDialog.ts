/**
 * Shared native `<dialog>` modal lifecycle hook (`useNativeModalDialog.ts`).
 * Synchronizes `showModal()`/`close()` (with headless DOM fallback), registers Android
 * overlay back-stack cleanup, subscribes to the native `close` event via a stable ref,
 * and attaches a guarded `pointerdown` + `click` backdrop dismissal fallback when
 * `HTMLDialogElement.prototype.closedBy` is unsupported.
 * Author: Tanner
 */
import { useEffect, useRef, type RefObject } from 'react';
import { registerOverlayBackHandler } from './overlayBackStack';

export interface UseNativeModalDialogOptions {
  /** Reset `dialog.returnValue = ''` when the native `close` event fires. */
  resetReturnValue?: boolean;
}

export function useNativeModalDialog(
  dialogRef: RefObject<HTMLDialogElement | null>,
  open: boolean,
  onClose: () => void,
  options?: UseNativeModalDialogOptions,
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const resetReturnValueRef = useRef(Boolean(options?.resetReturnValue));
  resetReturnValueRef.current = Boolean(options?.resetReturnValue);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') {
          try {
            dialog.showModal();
          } catch {
            dialog.setAttribute?.('open', '');
          }
        } else {
          dialog.setAttribute?.('open', '');
        }
      }
    } else if (dialog.open) {
      if (typeof dialog.close === 'function') {
        dialog.close();
      } else {
        dialog.removeAttribute?.('open');
      }
    }
  }, [dialogRef, open]);

  useEffect(() => {
    if (!open) return;
    return registerOverlayBackHandler(() => {
      const dialog = dialogRef.current;
      if (dialog?.open && typeof dialog.close === 'function') {
        dialog.close();
      } else {
        if (dialog?.open) dialog.removeAttribute?.('open');
        onCloseRef.current();
      }
    });
  }, [dialogRef, open]);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    let compositionActive = false;
    let keydownComposing = false;
    const handleCompositionStart = () => {
      compositionActive = true;
    };
    const handleCompositionEnd = () => {
      compositionActive = false;
      keydownComposing = false;
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      keydownComposing = Boolean(event.isComposing || event.keyCode === 229);
    };
    const handleCancel = (event: Event) => {
      if (compositionActive || keydownComposing) {
        event.preventDefault();
        keydownComposing = false;
      }
    };
    const handleClose = () => {
      if (resetReturnValueRef.current) dialog.returnValue = '';
      onCloseRef.current();
    };
    dialog.addEventListener('compositionstart', handleCompositionStart);
    dialog.addEventListener('compositionend', handleCompositionEnd);
    dialog.addEventListener('keydown', handleKeyDown);
    dialog.addEventListener('cancel', handleCancel);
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
      dialog.removeEventListener('compositionstart', handleCompositionStart);
      dialog.removeEventListener('compositionend', handleCompositionEnd);
      dialog.removeEventListener('keydown', handleKeyDown);
      dialog.removeEventListener('cancel', handleCancel);
      dialog.removeEventListener('close', handleClose);
      if (onPointerDown) dialog.removeEventListener('pointerdown', onPointerDown);
      if (onClick) dialog.removeEventListener('click', onClick);
    };
  }, [dialogRef, open]);
}
