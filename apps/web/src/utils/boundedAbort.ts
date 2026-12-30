/**
 * Shared bounded timeout + parent-signal AbortController and promise-abort racing helpers.
 * Pure Web API utility (no React or Node dependencies).
 * Author: Tanner
 */

export interface BoundedAbortHandle {
  ctrl: AbortController;
  signal: AbortSignal;
  isCallerAborted: () => boolean;
  isTimedOut: () => boolean;
  cleanup: () => void;
}

export function createBoundedAbort(timeoutMs: number, parentSignal?: AbortSignal): BoundedAbortHandle {
  const ctrl = new AbortController();
  let timedOut = false;
  let callerAborted = Boolean(parentSignal?.aborted);
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      globalThis.clearTimeout(timer);
      timer = undefined;
    }
  };

  const onParentAbort = () => {
    callerAborted = true;
    clearTimer();
    ctrl.abort();
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      ctrl.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  if (!ctrl.signal.aborted) {
    timer = globalThis.setTimeout(() => {
      timer = undefined;
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);
  }

  return {
    ctrl,
    signal: ctrl.signal,
    isCallerAborted: () => callerAborted || Boolean(parentSignal?.aborted),
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimer();
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

export function raceWithAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}
