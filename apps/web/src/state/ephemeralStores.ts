/**
 * Osmat v2.5.1 — Fine-Grained External Ephemeral Stores (`ephemeralStores.ts`).
 * Isolates 60Hz high-frequency state (`composerText`, live SSE text/thinking deltas) out of root `useProductStore`
 * via React 19 `useSyncExternalStore`, reducing unrelated component re-renders during typing & streaming to ZERO.
 * Also provides rAF frame batching and tracked timer management for AgentHub remote SSE streams.
 * Author: Tanner
 */
import type {
  CompactionPayload, ContextEditPayload, ModelPricePerMillion, ResolvedHarnessMode, SessionTreeEntry, WireTokenUsage,
} from '@osmat/protocol';
import { useSyncExternalStore } from 'react';
import { registerPlatformTenantCacheResetHook } from '../lib/platformCacheReset';
import { estimateTokenUsageUsd, resolveTotalPromptTokens, safeNonNegativeTokenCount } from '../lib/usageCost';
import { createRafBatcher as createCoreRafBatcher } from '@xiaoran7/agenthub-remote-core/transport';

type Listener = () => void;

// A run may include many model requests. Keep cumulative run totals separate from single-turn prompt size.
export const lastUsageBySession = new Map<string, WireTokenUsage>();
export const lastTurnUsageBySession = new Map<string, WireTokenUsage>();
const lastRunCostUsdBySession = new Map<string, number | null>();
const sessionCumulativeUsageBySession = new Map<string, SessionCumulativeUsage>();
const reportedRunCountBySession = new Map<string, number>();
let localUsageVersion = 0;
const localUsageListeners = new Set<Listener>();

function notifyLocalUsageListeners(): void {
  localUsageVersion += 1;
  for (const fn of localUsageListeners) fn();
}

export function subscribeLocalUsage(listener: Listener): () => void {
  localUsageListeners.add(listener);
  return () => {
    localUsageListeners.delete(listener);
  };
}

export function getLocalUsageVersion(): number {
  return localUsageVersion;
}

function useLocalUsageVersion(): number {
  return useSyncExternalStore(subscribeLocalUsage, getLocalUsageVersion, () => 0);
}

export interface SessionCumulativeUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  runCount: number;
  pricedRunCount: number;
  hasUnpricedRuns: boolean;
  totalCostUsd: number | null;
}

export interface LocalUsageAggregate {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  sessionCount: number;
  runCount: number;
  reportedRunCount: number;
  hasUnreportedRuns: boolean;
  pricedRunCount: number;
  hasUnpricedRuns: boolean;
  totalCostUsd: number | null;
}

export interface SessionRunUsageSnapshot {
  totalUsage?: WireTokenUsage;
  lastTurnUsage?: WireTokenUsage;
  lastRunCostUsd: number | null;
  sessionUsage?: SessionCumulativeUsage;
}

export function recordSessionRunUsage(
  sessionId: string,
  params: {
    turnsExecuted: number;
    usage: WireTokenUsage;
    lastTurnUsage?: WireTokenUsage;
    price?: ModelPricePerMillion;
  },
): void {
  if (params.turnsExecuted <= 0) return;
  lastUsageBySession.set(sessionId, params.usage);
  if (params.lastTurnUsage) lastTurnUsageBySession.set(sessionId, params.lastTurnUsage);
  else lastTurnUsageBySession.delete(sessionId);

  const runCostUsd = estimateTokenUsageUsd(params.usage, params.price);
  lastRunCostUsdBySession.set(sessionId, runCostUsd);

  const prev = sessionCumulativeUsageBySession.get(sessionId) ?? {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    runCount: 0,
    pricedRunCount: 0,
    hasUnpricedRuns: false,
    totalCostUsd: null,
  };
  const reported = params.usage.reported !== false;
  const inputTokens = prev.inputTokens + (reported ? resolveTotalPromptTokens(params.usage) : 0);
  const outputTokens = prev.outputTokens + (reported ? safeNonNegativeTokenCount(params.usage.outputTokens) : 0);
  const cacheReadTokens = prev.cacheReadTokens + (reported ? safeNonNegativeTokenCount(params.usage.cacheReadTokens) : 0);
  const cacheWriteTokens = prev.cacheWriteTokens + (reported ? safeNonNegativeTokenCount(params.usage.cacheWriteTokens) : 0);
  const prevReportedCount = reportedRunCountBySession.get(sessionId) ?? 0;
  reportedRunCountBySession.set(sessionId, prevReportedCount + (reported ? 1 : 0));
  const pricedRunCount = prev.pricedRunCount + (runCostUsd !== null ? 1 : 0);
  const totalCostUsd = runCostUsd !== null ? (prev.totalCostUsd ?? 0) + runCostUsd : prev.totalCostUsd;

  sessionCumulativeUsageBySession.set(sessionId, {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    runCount: prev.runCount + 1,
    pricedRunCount,
    hasUnpricedRuns: prev.hasUnpricedRuns || runCostUsd === null,
    totalCostUsd,
  });
  notifyLocalUsageListeners();
}

export function getSessionReportedRunCount(sessionId: string | undefined): number {
  if (!sessionId || !lastUsageBySession.has(sessionId)) return 0;
  return reportedRunCountBySession.get(sessionId) ?? 0;
}

export function getSessionRunUsage(sessionId: string | undefined): SessionRunUsageSnapshot | undefined {
  if (!sessionId) return undefined;
  const totalUsage = lastUsageBySession.get(sessionId);
  if (!totalUsage) {
    lastTurnUsageBySession.delete(sessionId);
    lastRunCostUsdBySession.delete(sessionId);
    sessionCumulativeUsageBySession.delete(sessionId);
    reportedRunCountBySession.delete(sessionId);
    return undefined;
  }
  const lastTurnUsage = lastTurnUsageBySession.get(sessionId);
  const lastRunCostUsd = lastRunCostUsdBySession.get(sessionId) ?? null;
  const sessionUsage = sessionCumulativeUsageBySession.get(sessionId);
  return { totalUsage, lastTurnUsage, lastRunCostUsd, sessionUsage };
}

export function getLocalUsageAggregate(): LocalUsageAggregate {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let sessionCount = 0;
  let runCount = 0;
  let reportedRunCount = 0;
  let hasUnreportedRuns = false;
  let pricedRunCount = 0;
  let hasUnpricedRuns = false;
  let totalCostUsd = 0;

  for (const [sessionId, usage] of sessionCumulativeUsageBySession) {
    if (!lastUsageBySession.has(sessionId)) continue;
    sessionCount += 1;
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
    cacheReadTokens += usage.cacheReadTokens;
    cacheWriteTokens += usage.cacheWriteTokens;
    runCount += usage.runCount;
    const sessionReported = reportedRunCountBySession.get(sessionId) ?? 0;
    reportedRunCount += sessionReported;
    if (sessionReported < usage.runCount) hasUnreportedRuns = true;
    pricedRunCount += usage.pricedRunCount;
    if (usage.hasUnpricedRuns) hasUnpricedRuns = true;
    if (usage.totalCostUsd !== null) totalCostUsd += usage.totalCostUsd;
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    sessionCount,
    runCount,
    reportedRunCount,
    hasUnreportedRuns,
    pricedRunCount,
    hasUnpricedRuns,
    totalCostUsd: pricedRunCount > 0 ? totalCostUsd : null,
  };
}

export function useSessionRunUsage(sessionId: string | undefined): SessionRunUsageSnapshot | undefined {
  useLocalUsageVersion();
  return getSessionRunUsage(sessionId);
}

export function useLocalUsageAggregate(): LocalUsageAggregate {
  useLocalUsageVersion();
  return getLocalUsageAggregate();
}

export function clearSessionRunUsage(sessionId: string): void {
  const deletedUsage = lastUsageBySession.delete(sessionId);
  const deletedTurn = lastTurnUsageBySession.delete(sessionId);
  const deletedCost = lastRunCostUsdBySession.delete(sessionId);
  const deletedCum = sessionCumulativeUsageBySession.delete(sessionId);
  const deletedRep = reportedRunCountBySession.delete(sessionId);
  if (deletedUsage || deletedTurn || deletedCost || deletedCum || deletedRep) {
    notifyLocalUsageListeners();
  }
}

export function buildLiveCompactionEntries(params: {
  runId: string;
  parentId: string | null;
  harnessMode: ResolvedHarnessMode;
  trigger: CompactionPayload['trigger'];
  tokensBefore: number;
  tokensAfter: number;
  summary: string;
  compaction?: CompactionPayload;
  edits?: ContextEditPayload[];
  nowMs?: number;
  seq?: number;
}): SessionTreeEntry[] {
  const stamp = params.nowMs ?? Date.now();
  const seqSuffix = params.seq !== undefined ? `_${params.seq}` : '';
  const timestamp = new Date(stamp).toISOString();
  const out: SessionTreeEntry[] = [];
  let cursorParentId = params.parentId;
  if (params.edits && params.edits.length > 0) {
    for (let i = 0; i < params.edits.length; i += 1) {
      const edit = params.edits[i]!;
      const editId = `${params.runId}_edit_${stamp}${seqSuffix}_${i}`;
      out.push({
        id: editId,
        parentId: cursorParentId,
        timestamp,
        kind: 'context_edit',
        harnessMode: params.harnessMode,
        contextEdit: edit,
        tokenEstimate: 0,
      });
      cursorParentId = editId;
    }
  }
  const compaction: CompactionPayload | undefined = params.compaction ?? (
    params.tokensAfter > 0
      ? {
          trigger: params.trigger,
          goal: '',
          constraints: [],
          done: [],
          inProgress: [],
          keyDecisions: [],
          nextSteps: [],
          readFiles: [],
          modifiedFiles: [],
          tokensBefore: params.tokensBefore,
          tokensAfter: params.tokensAfter,
          firstKeptEntryId: null,
        }
      : undefined
  );
  out.push({
    id: `${params.runId}_compact_${stamp}${seqSuffix}`,
    parentId: cursorParentId,
    timestamp,
    kind: 'compaction',
    harnessMode: params.harnessMode,
    content: params.summary,
    ...(compaction ? { compaction } : {}),
  });
  return out;
}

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

export function useStreamingReply(sessionId: string | undefined) {
  return useSyncExternalStore(subscribeStreamingDelta, () => Boolean(
    sessionId && currentStreamingDelta?.sessionId === sessionId && currentStreamingDelta.assistantText.trim(),
  ), () => false);
}

export function resetEphemeralTenantStores(): void {
  setComposerTextValue('');
  const hadUsage =
    lastUsageBySession.size > 0 ||
    lastTurnUsageBySession.size > 0 ||
    lastRunCostUsdBySession.size > 0 ||
    sessionCumulativeUsageBySession.size > 0 ||
    reportedRunCountBySession.size > 0;
  lastUsageBySession.clear();
  lastTurnUsageBySession.clear();
  lastRunCostUsdBySession.clear();
  sessionCumulativeUsageBySession.clear();
  reportedRunCountBySession.clear();
  if (hadUsage) notifyLocalUsageListeners();
  setStreamingDeltaSnapshot(null);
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
  cancel: (key: string) => void;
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
    cancel(key) {
      const prev = timers.get(key);
      if (prev === undefined) return;
      clearTimeout(prev);
      timers.delete(key);
    },
    clearAll() {
      for (const id of timers.values()) clearTimeout(id);
      timers.clear();
    },
  };
}

registerPlatformTenantCacheResetHook(resetEphemeralTenantStores);
