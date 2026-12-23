/**
 * Osmat v2.5.1 — Fine-Grained External Ephemeral Stores (`ephemeralStores.ts`).
 * Isolates 60Hz high-frequency state (`composerText`, live SSE text/thinking deltas) out of root `useProductStore`
 * via React 19 `useSyncExternalStore`, reducing unrelated component re-renders during typing & streaming to ZERO.
 * Also provides rAF frame batching and tracked timer management for AgentHub remote SSE streams.
 * Author: Tanner
 */
import type { WireTokenUsage } from '@osmat/protocol';
import { useSyncExternalStore } from 'react';
import { createRafBatcher as createCoreRafBatcher } from '@xiaoran7/agenthub-remote-core/transport';

type Listener = () => void;

// A run may include many model requests. Its cumulative input is never a message length.
export const lastUsageBySession = new Map<string, WireTokenUsage>();

/* ==========================================================================
   1. Composer Input External Store (Zero App/Sidebar/Timeline Re-renders per Keystroke)
   ========================================================================== */
let currentComposerText = '';
const composerListeners = new Set<Listener>();

export function getComposerText(): string {
  return currentComposerText;
}

export function setComposerTextValue(next: string): void {
  if (next === currentComposerText) return;
  currentComposerText = next;
  for (const fn of composerListeners) fn();
}

export function subscribeComposerText(listener: Listener): () => void {
  composerListeners.add(listener);
  return () => {
    composerListeners.delete(listener);
  };
}

export function useComposerText(): string {
  return useSyncExternalStore(subscribeComposerText, getComposerText, () => '');
}

/* ==========================================================================
   2. Live Streaming Delta External Store (60Hz Token Updates Isolated to Leaf Bubble)
   ========================================================================== */
export interface StreamingDeltaSnapshot {
  runId: string;
  sessionId: string;
  thinkingText: string;
  assistantText: string;
  toolSummaries?: Readonly<Record<string, string>>;
}

function areToolSummariesEqual(
  a?: Readonly<Record<string, string>>,
  b?: Readonly<Record<string, string>>,
): boolean {
  if (a === b) return true;
  const aKeys = a ? Object.keys(a) : [];
  const bKeys = b ? Object.keys(b) : [];
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (a![key] !== b![key]) return false;
  }
  return true;
}

let currentStreamingDelta: StreamingDeltaSnapshot | null = null;
const streamingDeltaListeners = new Set<Listener>();

export function getStreamingDeltaSnapshot(): StreamingDeltaSnapshot | null {
  return currentStreamingDelta;
}

export function setStreamingDeltaSnapshot(next: StreamingDeltaSnapshot | null): void {
  if (
    currentStreamingDelta === next ||
    (currentStreamingDelta &&
      next &&
      currentStreamingDelta.runId === next.runId &&
      currentStreamingDelta.sessionId === next.sessionId &&
      currentStreamingDelta.thinkingText === next.thinkingText &&
      currentStreamingDelta.assistantText === next.assistantText &&
      areToolSummariesEqual(currentStreamingDelta.toolSummaries, next.toolSummaries))
  ) {
    return;
  }
  currentStreamingDelta = next;
  for (const fn of streamingDeltaListeners) fn();
}

export function subscribeStreamingDelta(listener: Listener): () => void {
  streamingDeltaListeners.add(listener);
  return () => {
    streamingDeltaListeners.delete(listener);
  };
}

export function useStreamingDeltaForSession(sessionId: string | undefined): StreamingDeltaSnapshot | null {
  const snap = useSyncExternalStore(subscribeStreamingDelta, getStreamingDeltaSnapshot, () => null);
  if (!sessionId || !snap || snap.sessionId !== sessionId) return null;
  return snap;
}

/* ==========================================================================
   3. Zero-Re-Render Header Scrolled State Bridge (Direct DOM Attribute Toggle)
   ========================================================================== */
let headerHostEl: HTMLElement | null = null;
let headerScrolledState = false;

export function bindHeaderScrolledHost(el: HTMLElement | null): void {
  headerHostEl = el;
  if (el) {
    if (headerScrolledState) el.setAttribute('data-scrolled', 'true');
    else el.removeAttribute('data-scrolled');
  }
}

export function setHeaderScrolledFast(scrolled: boolean): void {
  if (headerScrolledState === scrolled) return;
  headerScrolledState = scrolled;
  const el = headerHostEl;
  if (!el) return;
  if (scrolled) el.setAttribute('data-scrolled', 'true');
  else el.removeAttribute('data-scrolled');
}

/* ==========================================================================
   4. Reusable rAF Frame Batcher & Tracked Timeout Bag (Zero Timer Leaks)
   ========================================================================== */
export function createRafBatcher<T>(onFlush: (items: T[]) => void): {
  push: (item: T) => void;
  flush: () => void;
  cancel: () => void;
} {
  const core = createCoreRafBatcher<T>(onFlush);
  return {
    push: (item: T) => core.push([item]),
    flush: () => core.flushNow(),
    cancel: () => core.cancel(),
  };
}

export function createTimerBag(): {
  schedule: (key: string, fn: () => void, delayMs: number) => void;
  clearAll: () => void;
} {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  return {
    schedule(key, fn, delayMs) {
      const prev = timers.get(key);
      if (prev !== undefined) clearTimeout(prev);
      const id = setTimeout(() => {
        timers.delete(key);
        fn();
      }, delayMs);
      timers.set(key, id);
    },
    clearAll() {
      for (const id of timers.values()) clearTimeout(id);
      timers.clear();
    },
  };
}
