/**
 * Shared IME composition lifecycle guard for desktop and mobile WebView composers (`useImeCompositionGuard.ts`).
 * - Tracks `compositionstart` / `compositionend` alongside `nativeEvent.isComposing`,
 *   `event.key === 'Process'`, and `nativeEvent.keyCode === 229`.
 * - Guards Safari/WebKit and Android WebView post-`compositionend` trailing `Enter`,
 *   `Escape`, and `Tab` via a conservative window (default 100 ms), staying idempotent
 *   for the exact same `KeyboardEvent` instance across capture/bubble phases and clearing
 *   immediately on any other key, `onBlur`, scope change, or explicit `reset()`.
 * Author: Tanner
 */
import { useEffect, useRef } from 'react';

export const DEFAULT_IME_POST_END_WINDOW_MS = 100;
const POST_END_SUPPRESSED_KEYS = new Set(['Enter', 'Escape', 'Tab']);

export interface ImeCompositionEventLike {
  timeStamp?: number;
}

export interface ImeKeyboardEventLike {
  key?: string;
  timeStamp?: number;
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

export interface ImeCompositionGuardOptions {
  /** Scope key whose change automatically resets composition state (e.g. session/draft scope or menu mode). */
  scopeKey?: string | number | boolean | null;
  /** Conservative post-compositionend suppression window in ms (default: 100). */
  postEndWindowMs?: number;
  /** Optional monotonic clock override for deterministic tests. */
  now?: () => number;
}

export interface ImeCompositionInputProps {
  readonly onCompositionStart: () => void;
  readonly onCompositionEnd: (event?: ImeCompositionEventLike) => void;
  readonly onBlur: () => void;
}

export interface ImeCompositionGuard extends ImeCompositionInputProps {
  readonly inputProps: ImeCompositionInputProps;
  readonly reset: () => void;
  readonly isComposing: () => boolean;
  readonly isComposingKeyEvent: (event: ImeKeyboardEventLike) => boolean;
}

function defaultNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function readValidTimeStamp(event?: { timeStamp?: number } | null): number | null {
  return typeof event?.timeStamp === 'number' && Number.isFinite(event.timeStamp) && event.timeStamp > 0
    ? event.timeStamp
    : null;
}

export function createImeCompositionGuard(
  options: Omit<ImeCompositionGuardOptions, 'scopeKey'> = {},
): ImeCompositionGuard {
  const postEndWindowMs = Math.max(0, options.postEndWindowMs ?? DEFAULT_IME_POST_END_WINDOW_MS);
  const now = options.now ?? defaultNow;

  let composing = false;
  let lastEndEventTs: number | null = null;
  let lastEndNowMs: number | null = null;
  let lastSuppressedEvent: object | null = null;

  const clearPostEndSuppression = () => {
    lastEndEventTs = null;
    lastEndNowMs = null;
  };

  const reset = () => {
    composing = false;
    lastSuppressedEvent = null;
    clearPostEndSuppression();
  };

  const onCompositionStart = () => {
    composing = true;
    lastSuppressedEvent = null;
    clearPostEndSuppression();
  };

  const onCompositionEnd = (event?: ImeCompositionEventLike) => {
    composing = false;
    lastSuppressedEvent = null;
    lastEndEventTs = readValidTimeStamp(event);
    lastEndNowMs = now();
  };

  const isWithinPostEndWindow = (event: ImeKeyboardEventLike): boolean => {
    if (postEndWindowMs <= 0) return false;
    const eventTs = readValidTimeStamp(event);
    if (eventTs !== null && lastEndEventTs !== null) {
      return Math.abs(eventTs - lastEndEventTs) < postEndWindowMs;
    }
    if (lastEndNowMs !== null) {
      return Math.abs(now() - lastEndNowMs) < postEndWindowMs;
    }
    return false;
  };

  const isComposingKeyEvent = (event: ImeKeyboardEventLike): boolean => {
    const native = event.nativeEvent ?? event;
    if (lastSuppressedEvent !== null && native === lastSuppressedEvent) {
      return true;
    }
    lastSuppressedEvent = null;

    if (
      Boolean(native.isComposing) ||
      composing ||
      event.key === 'Process' ||
      native.keyCode === 229
    ) {
      return true;
    }

    if (lastEndNowMs === null && lastEndEventTs === null) return false;

    if (!event.key || !POST_END_SUPPRESSED_KEYS.has(event.key)) {
      clearPostEndSuppression();
      return false;
    }

    const shouldSuppress = isWithinPostEndWindow(event);
    clearPostEndSuppression();
    if (shouldSuppress) {
      lastSuppressedEvent = native;
    }
    return shouldSuppress;
  };

  const isComposing = () => composing;

  const inputProps: ImeCompositionInputProps = {
    onCompositionStart,
    onCompositionEnd,
    onBlur: reset,
  };

  return {
    ...inputProps,
    inputProps,
    reset,
    isComposing,
    isComposingKeyEvent,
  };
}

export function useImeCompositionGuard(options?: ImeCompositionGuardOptions): ImeCompositionGuard {
  const scopeKey = options?.scopeKey;
  const guardRef = useRef<ImeCompositionGuard | null>(null);
  if (!guardRef.current) {
    guardRef.current = createImeCompositionGuard({
      postEndWindowMs: options?.postEndWindowMs,
      now: options?.now,
    });
  }

  useEffect(() => {
    guardRef.current?.reset();
    return () => { guardRef.current?.reset(); };
  }, [scopeKey]);

  return guardRef.current;
}
