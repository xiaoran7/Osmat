/**
 * Linked timeout + caller AbortSignal helper without relying on `AbortSignal.any`
 * (compatible with Android WebView builds older than Chromium 116).
 * Author: Tanner
 */

export interface LinkedTimeoutAbort {
  signal: AbortSignal;
  cleanup: () => void;
}

export function createLinkedTimeoutAbort(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number,
): LinkedTimeoutAbort {
  const controller = new AbortController();
  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }

  let cleaned = false;
  const onCallerAbort = () => {
    cleanup();
    controller.abort(callerSignal?.reason);
  };
  const timer = setTimeout(() => {
    cleanup();
    controller.abort();
  }, timeoutMs);
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  };

  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  return { signal: controller.signal, cleanup };
}
