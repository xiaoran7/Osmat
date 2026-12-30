/**
 * Unit tests for shared bounded timeout + parent-signal abort helpers.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBoundedAbort, raceWithAbortSignal } from '../src/utils/boundedAbort';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createBoundedAbort', () => {
  it('marks pre-aborted parentSignal as caller-aborted immediately without timing out', () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    parent.abort();

    const bound = createBoundedAbort(1_000, parent.signal);
    expect(bound.signal).toBe(bound.ctrl.signal);
    expect(bound.signal.aborted).toBe(true);
    expect(bound.isCallerAborted()).toBe(true);
    expect(bound.isTimedOut()).toBe(false);

    vi.advanceTimersByTime(5_000);
    expect(bound.isTimedOut()).toBe(false);
    expect(bound.isCallerAborted()).toBe(true);
    bound.cleanup();
  });

  it('sets caller-aborted flag when parentSignal aborts before timeout', () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const bound = createBoundedAbort(1_000, parent.signal);

    expect(bound.signal.aborted).toBe(false);
    expect(bound.isCallerAborted()).toBe(false);
    expect(bound.isTimedOut()).toBe(false);

    parent.abort();
    expect(bound.signal.aborted).toBe(true);
    expect(bound.isCallerAborted()).toBe(true);
    expect(bound.isTimedOut()).toBe(false);

    vi.advanceTimersByTime(2_000);
    expect(bound.isTimedOut()).toBe(false);
    bound.cleanup();
  });

  it('sets timedOut flag when timeout elapses without caller abort', () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const bound = createBoundedAbort(500, parent.signal);

    vi.advanceTimersByTime(499);
    expect(bound.signal.aborted).toBe(false);
    expect(bound.isTimedOut()).toBe(false);
    expect(bound.isCallerAborted()).toBe(false);

    vi.advanceTimersByTime(1);
    expect(bound.signal.aborted).toBe(true);
    expect(bound.isTimedOut()).toBe(true);
    expect(bound.isCallerAborted()).toBe(false);
    bound.cleanup();
  });

  it('clears timeout timer and removes parentSignal abort listener on cleanup', () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const addSpy = vi.spyOn(parent.signal, 'addEventListener');
    const removeSpy = vi.spyOn(parent.signal, 'removeEventListener');

    const bound = createBoundedAbort(500, parent.signal);
    expect(addSpy).toHaveBeenCalledTimes(1);
    const listener = addSpy.mock.calls[0]?.[1];

    bound.cleanup();
    expect(removeSpy).toHaveBeenCalledWith('abort', listener);

    vi.advanceTimersByTime(1_000);
    expect(bound.signal.aborted).toBe(false);
    expect(bound.isTimedOut()).toBe(false);

    parent.abort();
    expect(bound.signal.aborted).toBe(false);
  });
});

describe('raceWithAbortSignal', () => {
  it('rejects immediately with AbortError on pre-aborted signal and suppresses late rejection', async () => {
    const ctrl = new AbortController();
    ctrl.abort();

    let rejectLater!: (err: Error) => void;
    const pending = new Promise<string>((_resolve, reject) => {
      rejectLater = reject;
    });

    await expect(raceWithAbortSignal(pending, ctrl.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });

    rejectLater(new Error('late failure'));
    await Promise.resolve();
  });

  it('rejects with AbortError when signal aborts while promise is pending', async () => {
    const ctrl = new AbortController();
    const never = new Promise<string>(() => undefined);

    const raced = raceWithAbortSignal(never, ctrl.signal);
    ctrl.abort();

    await expect(raced).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('removes abort listener when raced promise resolves', async () => {
    const ctrl = new AbortController();
    const addSpy = vi.spyOn(ctrl.signal, 'addEventListener');
    const removeSpy = vi.spyOn(ctrl.signal, 'removeEventListener');

    const result = await raceWithAbortSignal(Promise.resolve('ok'), ctrl.signal);
    expect(result).toBe('ok');
    expect(addSpy).toHaveBeenCalledTimes(1);
    const listener = addSpy.mock.calls[0]?.[1];
    expect(removeSpy).toHaveBeenCalledWith('abort', listener);
  });

  it('removes abort listener when raced promise rejects', async () => {
    const ctrl = new AbortController();
    const addSpy = vi.spyOn(ctrl.signal, 'addEventListener');
    const removeSpy = vi.spyOn(ctrl.signal, 'removeEventListener');

    await expect(raceWithAbortSignal(Promise.reject(new Error('boom')), ctrl.signal)).rejects.toThrow('boom');
    expect(addSpy).toHaveBeenCalledTimes(1);
    const listener = addSpy.mock.calls[0]?.[1];
    expect(removeSpy).toHaveBeenCalledWith('abort', listener);
  });
});
