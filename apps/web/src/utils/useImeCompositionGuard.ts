/**
 * Shared IME composition lifecycle guard for desktop and mobile WebView composers.
 * - Tracks `compositionstart` / `compositionend` alongside `nativeEvent.isComposing`,
 *   `event.key === 'Process'`, and `nativeEvent.keyCode === 229`.
 * - Guards Safari/WebKit post-`compositionend` trailing Enter via a same-tick microtask flag
 *   combined with a conservative post-end window (default 100 ms), clearing immediately on
 *   the consumed trailing Enter, any non-Enter key, `onBlur`, scope change, or explicit `reset()`.
 * Author: Tanner
 */
import { useEffect, useMemo, useRef } from 'react';

export const DEFAULT_IME_POST_END_WINDOW_MS = 100;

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

export interface ImeCompositionGuard {
  readonly onCompositionStart: () => void;
  readonly onCompositionEnd: (event?: ImeCompositionEventLike) => void;
  readonly onBlur: () => void;
  readonly reset: () => void;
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
  let justEndedInMicrotask = false;
  let microtaskToken = 0;
  let lastEndEventTs: number | null = null;
  let lastEndNowMs: number | null = null;

  const clearPostEndSuppression = () => {
    microtaskToken += 1;
    justEndedInMicrotask = false;
    lastEndEventTs = null;
    lastEndNowMs = null;
  };

  const reset = () => {
    composing = false;
    clearPostEndSuppression();
  };

  const onCompositionStart = () => {
    composing = true;
    clearPostEndSuppression();
  };

  const onCompositionEnd = (event?: ImeCompositionEventLike) => {
    composing = false;
    const token = ++microtaskToken;
    justEndedInMicrotask = true;
    lastEndEventTs = readValidTimeStamp(event);
    lastEndNowMs = now();
    queueMicrotask(() => {
      if (microtaskToken === token) {
        justEndedInMicrotask = false;
      }
    });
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
    if (
      Boolean(native.isComposing) ||
      composing ||
      event.key === 'Process' ||
      native.keyCode === 229
    ) {
      return true;
    }

    const postEndActive = justEndedInMicrotask || lastEndNowMs !== null || lastEndEventTs !== null;
    if (!postEndActive) return false;

    if (event.key !== 'Enter') {
      clearPostEndSuppression();
      return false;
    }

    const shouldSuppress = justEndedInMicrotask || isWithinPostEndWindow(event);
    clearPostEndSuppression();
    return shouldSuppress;
  };

  return {
    onCompositionStart,
    onCompositionEnd,
    onBlur: reset,
    reset,
    isComposingKeyEvent,
  };
}

export function useImeCompositionGuard(options?: ImeCompositionGuardOptions): ImeCompositionGuard {
  const scopeKey = options?.scopeKey;
  const postEndWindowMs = options?.postEndWindowMs;
  const now = options?.now;

  const guardRef = useRef<ImeCompositionGuard | null>(null);
  if (!guardRef.current) {
    guardRef.current = createImeCompositionGuard({ postEndWindowMs, now });
  }

  useEffect(() => {
    guardRef.current?.reset();
  }, [scopeKey]);

  useEffect(() => () => {
    guardRef.current?.reset();
  }, []);

  return useMemo<ImeCompositionGuard>(
    () => ({
      onCompositionStart: () => guardRef.current?.onCompositionStart(),
      onCompositionEnd: (event) => guardRef.current?.onCompositionEnd(event),
      onBlur: () => guardRef.current?.onBlur(),
      reset: () => guardRef.current?.reset(),
      isComposingKeyEvent: (event) => guardRef.current?.isComposingKeyEvent(event) ?? false,
    }),
    [],
  );
}
