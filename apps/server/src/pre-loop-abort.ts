/**
 * Detached abort-race helper for pre-loop setup awaits in `POST /v1/runs/stream`.
 * Detaches caller waits on run abort without cancelling shared in-flight probes.
 * Author: Tanner
 */

export const PRE_LOOP_ABORT_MESSAGE = '已停止当前生成';

export class PreLoopAbortError extends Error {
  constructor(message = PRE_LOOP_ABORT_MESSAGE) {
    super(message);
    this.name = 'PreLoopAbortError';
  }
}

export async function raceWithDetachedAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.then(() => undefined, () => undefined);
    throw new PreLoopAbortError();
  }
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      onAbort = () => {
        if (settled) return;
        settled = true;
        reject(new PreLoopAbortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        },
      );
    });
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
