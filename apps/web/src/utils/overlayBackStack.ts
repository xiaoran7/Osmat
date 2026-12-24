/**
 * Osmat — Global Overlay Back-Stack (`overlayBackStack.ts`).
 * Manages LIFO overlay dismissal handlers for Android hardware back and modal/tooltip layering.
 * Kept in `utils/` so both `useNativeModalDialog` and `Primitives.tsx` share one stack without circular imports.
 * Author: Tanner
 */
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
