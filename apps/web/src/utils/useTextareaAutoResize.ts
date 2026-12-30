import { useLayoutEffect, type RefObject } from 'react';

export const TEXTAREA_AUTO_RESIZE_MIN_PX = 30;
export const TEXTAREA_AUTO_RESIZE_MAX_PX = 168;

export function supportsFieldSizing(): boolean {
  return (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('field-sizing', 'content')
  );
}

export function useTextareaAutoResize(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  value: string,
  visible = true,
): void {
  useLayoutEffect(() => {
    if (!visible || supportsFieldSizing()) return;
    const el = textareaRef.current;
    if (!el) return;
    const prevHeight = el.style.height;
    const prevOverflowY = el.style.overflowY;
    el.style.height = 'auto';
    const rawH = el.scrollHeight;
    if (rawH <= 0) {
      el.style.height = prevHeight;
      el.style.overflowY = prevOverflowY;
      return;
    }
    const borders = el.offsetHeight - el.clientHeight || 0;
    el.style.height = `${Math.min(TEXTAREA_AUTO_RESIZE_MAX_PX, Math.max(TEXTAREA_AUTO_RESIZE_MIN_PX, rawH + borders))}px`;
    el.style.overflowY = rawH > (el.clientHeight || TEXTAREA_AUTO_RESIZE_MAX_PX) ? 'auto' : 'hidden';
  }, [textareaRef, value, visible]);
}
