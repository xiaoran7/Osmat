/**
 * Osmat — Generic sequence-fenced AbortController probe hook (`useAbortableProbe.ts`).
 * Centralizes abort-on-overlap, stale-response fencing, finally ref cleanup, and unmount
 * cancellation for plugin connection probes and keyed MCP server pings.
 * Author: Tanner
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export interface AbortableProbeState<TResult, TKey = true> {
  running: boolean;
  activeKey: TKey | null;
  result: TResult | null;
  run: (task: (signal: AbortSignal) => Promise<TResult>, key?: TKey) => Promise<TResult | undefined>;
  invalidate: () => void;
}

export function useAbortableProbe<TResult, TKey = true>(): AbortableProbeState<TResult, TKey> {
  const [result, setResult] = useState<TResult | null>(null);
  const [activeKey, setActiveKey] = useState<TKey | null>(null);
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const invalidate = useCallback(() => {
    seqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setActiveKey(null);
    setResult(null);
  }, []);

  const run = useCallback(
    async (
      task: (signal: AbortSignal) => Promise<TResult>,
      key?: TKey,
    ): Promise<TResult | undefined> => {
      seqRef.current += 1;
      const seq = seqRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setActiveKey((key === undefined ? true : key) as TKey);
      setResult(null);
      try {
        const value = await task(controller.signal);
        if (seq !== seqRef.current || controller.signal.aborted) return undefined;
        setResult(value);
        return value;
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        if (seq === seqRef.current) {
          setActiveKey(null);
        }
      }
    },
    [],
  );

  useEffect(() => () => {
    seqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  return {
    running: activeKey !== null,
    activeKey,
    result,
    run,
    invalidate,
  };
}
