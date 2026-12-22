/**
 * Deadline racing, AbortController lifecycle, read-before-write token guards,
 * and journal diffStat helpers for `quickjs-runner.ts`.
 * Author: Tanner
 */
import type { CodemodeExecutionResult, WorkspaceOperations, WorkspaceReadResult } from '@osmat/protocol';
import { normalizeWorkspacePath } from '@osmat/harness';

export const GUEST_PRELUDE = `(function(bridge, toolNamesJson, storeJson) {
  "use strict";
  const toolNames = JSON.parse(toolNamesJson), pending = new Map(), storeMap = new Map(Object.entries(JSON.parse(storeJson)));
  let nextId = 1, finished = false;
  function lev(a, b) {
    if (a === b) return 0;
    const prev = Array.from({ length: b.length + 1 }, (_, j) => j), curr = new Array(b.length + 1);
    for (let i = 1; i <= a.length; i++) {
      curr[0] = i;
      for (let j = 1; j <= b.length; j++) curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + (a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1));
      for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
    }
    return prev[b.length];
  }
  function closestTool(prop) {
    const lo = prop.toLowerCase(), snake = prop.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    let best = null, bestDist = 4;
    for (const cand of toolNames) {
      const lc = cand.toLowerCase(), d = Math.min(lev(lo, lc), lev(snake, lc));
      if (d <= 3 && d < bestDist) { bestDist = d; best = cand; }
    }
    return best;
  }
  function fmt(v) {
    if (typeof v === "string") return v;
    if (v === undefined || v === null || typeof v === "number" || typeof v === "boolean") return String(v);
    if (v instanceof Error) return v.name + ": " + v.message;
    try { return JSON.stringify(v); } catch { return String(v); }
  }
  function done(ok, payload) { if (!finished) { finished = true; bridge("done", ok, payload); } }
  const backing = Object.create(null);
  for (const name of toolNames) {
    backing[name] = (args) => new Promise((resolve, reject) => {
      let encoded = "{}";
      try { encoded = args === undefined ? "{}" : JSON.stringify(args); } catch (e) { reject(e); return; }
      const id = nextId++;
      pending.set(id, { resolve, reject });
      bridge("call", id, name, encoded);
    });
  }
  Object.freeze(backing);
  globalThis.tools = new Proxy(backing, {
    get(target, prop) {
      if (typeof prop !== "string") return undefined;
      if (prop in target) return target[prop];
      if (prop === "then" || prop === "toJSON") return undefined;
      const hint = closestTool(prop);
      throw new TypeError("tools." + prop + " does not exist." + (hint ? " Did you mean tools." + hint + "?" : ""));
    },
    set() { throw new TypeError("Cannot mutate locked-down codemode tools surface."); },
    deleteProperty() { throw new TypeError("Cannot delete properties from locked-down codemode tools surface."); },
    defineProperty() { throw new TypeError("Cannot define properties on locked-down codemode tools surface."); }
  });
  const logFn = (...a) => bridge("console", a.map(fmt).join(" "));
  globalThis.console = Object.freeze({ log: logFn, info: logFn, warn: logFn, error: logFn, debug: logFn });
  globalThis.text = (v) => bridge("text", fmt(v));
  globalThis.store = (k, v) => { if (typeof k !== "string") throw new TypeError("store() key must be a string"); if (v === undefined) storeMap.delete(k); else storeMap.set(k, JSON.stringify(v)); };
  globalThis.load = (k) => { if (typeof k !== "string") throw new TypeError("load() key must be a string"); const raw = storeMap.get(k); return raw === undefined ? undefined : JSON.parse(raw); };
  globalThis.parseSpecWeightGrams = (spec) => {
    const m = /(\\d+(?:\\.\\d+)?)\\s*(kg|g|千克|克)\\s*(?:[*x×]\\s*(\\d+))?/i.exec(String(spec));
    if (!m) throw new Error("Unrecognized weight spec: " + spec);
    return Math.round(parseFloat(m[1]) * (m[2].toLowerCase() === "kg" || m[2] === "千克" ? 1000 : 1) * (m[3] ? parseInt(m[3], 10) : 1));
  };
  return {
    settle(id, ok, payloadJson) {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (!ok) { entry.reject(new Error(payloadJson)); return; }
      try { entry.resolve(payloadJson === undefined ? undefined : JSON.parse(payloadJson)); } catch (e) { entry.reject(e); }
    },
    run(fn) {
      let p;
      try { p = fn(); } catch (e) { done(false, fmt(e)); return; }
      Promise.resolve(p).then((val) => { try { done(true, val === undefined ? undefined : JSON.stringify(val)); } catch (e) { done(false, fmt(e)); } }, (err) => done(false, fmt(err)));
    },
    stalled() {
      if (finished || pending.size > 0) return false;
      done(false, "DeadlockError: Script is waiting on an unsettled Promise with zero pending host tool calls.");
      return true;
    }
  };
})`;

export function buildCodemodeTelemetry(
  code: string,
  finalOutput: string,
  journalCount: number,
  totalDurationMs: number,
): CodemodeExecutionResult['telemetry'] {
  const classicReactTurns = Math.max(2, journalCount * 2 + 1);
  const classicContextTokens = Math.max(2200, journalCount * 2800 + 2200);
  const classicEstimatedLatencyMs = Math.max(2800, journalCount * 1750 + 1800);
  const codemodeContextTokens = Math.max(24, Math.ceil((code.length + finalOutput.length) / 4));
  const contextSavedPct = Number(Math.max(0, Math.min(99.5, ((classicContextTokens - codemodeContextTokens) / classicContextTokens) * 100)).toFixed(1));
  const latencySavedPct = Number(Math.max(0, Math.min(99.5, ((classicEstimatedLatencyMs - (950 + totalDurationMs)) / classicEstimatedLatencyMs) * 100)).toFixed(1));
  return { classicReactTurns, classicContextTokens, classicEstimatedLatencyMs, codemodeTurns: 1, codemodeContextTokens, contextSavedPct, latencySavedPct };
}

export interface PassDeadlineController {
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
  readonly timeoutMs: number;
  isInterrupted: () => boolean;
  remainingMs: () => number;
  markInterrupted: (reason?: string) => void;
  dispose: () => void;
}

export function createPassDeadlineController(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): PassDeadlineController {
  const controller = new AbortController();
  const deadlineMs = performance.now() + timeoutMs;
  let interrupted = false;

  const markInterrupted = (reason?: string): void => {
    interrupted = true;
    if (!controller.signal.aborted) {
      controller.abort(new Error(reason ?? `TimeoutError: QuickJS execution exceeded ${timeoutMs}ms`));
    }
  };

  const onExternalAbort = (): void => {
    const msg =
      externalSignal?.reason instanceof Error
        ? externalSignal.reason.message
        : 'AbortError: QuickJS execution aborted';
    markInterrupted(msg);
  };

  let watchdog: ReturnType<typeof setTimeout> | null = null;
  if (externalSignal?.aborted) {
    onExternalAbort();
  } else {
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    watchdog = setTimeout(() => {
      markInterrupted(`TimeoutError: QuickJS execution exceeded ${timeoutMs}ms`);
    }, timeoutMs);
    watchdog.unref?.();
  }

  return {
    signal: controller.signal,
    deadlineMs,
    timeoutMs,
    isInterrupted: () => interrupted || controller.signal.aborted || Boolean(externalSignal?.aborted),
    remainingMs: () => Math.max(0, deadlineMs - performance.now()),
    markInterrupted,
    dispose: () => {
      if (watchdog !== null) {
        clearTimeout(watchdog);
        watchdog = null;
      }
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

export async function raceWithPassDeadline<T>(
  promise: Promise<T>,
  passCtrl: PassDeadlineController,
): Promise<T> {
  // Prevent unhandled rejections if the race settles via timeout/abort before the host tool finishes.
  void promise.catch(() => undefined);

  if (passCtrl.isInterrupted()) {
    const msg =
      passCtrl.signal.reason instanceof Error
        ? passCtrl.signal.reason.message
        : `TimeoutError: QuickJS execution exceeded ${passCtrl.timeoutMs}ms`;
    passCtrl.markInterrupted(msg);
    throw new Error(msg);
  }

  const remaining = passCtrl.remainingMs();
  if (remaining <= 0) {
    const msg = `TimeoutError: QuickJS execution exceeded ${passCtrl.timeoutMs}ms`;
    passCtrl.markInterrupted(msg);
    throw new Error(msg);
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          const msg =
            passCtrl.signal.reason instanceof Error
              ? passCtrl.signal.reason.message
              : 'AbortError: QuickJS execution aborted';
          reject(new Error(msg));
        };
        passCtrl.signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
          const msg = `TimeoutError: QuickJS execution exceeded ${passCtrl.timeoutMs}ms`;
          passCtrl.markInterrupted(msg);
          reject(new Error(msg));
        }, remaining);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (onAbort !== null) passCtrl.signal.removeEventListener('abort', onAbort);
  }
}

export function extractJournalDiffStat(
  resultValue: unknown,
): { additions: number; deletions: number } | undefined {
  if (!resultValue || typeof resultValue !== 'object') return undefined;
  const rec = resultValue as Record<string, unknown>;
  if (rec.ok !== true) return undefined;
  const ds = rec.diffStat;
  if (!ds || typeof ds !== 'object') return undefined;
  const { additions, deletions } = ds as Record<string, unknown>;
  if (typeof additions === 'number' && typeof deletions === 'number') {
    return { additions, deletions };
  }
  return undefined;
}

export async function resolveReadTokenForWrite(
  workspace: WorkspaceOperations,
  rawPath: string,
  explicitToken: unknown,
  readTokens: Map<string, string>,
): Promise<
  | { ok: true; normPath: string; readToken: string | undefined; pre: WorkspaceReadResult }
  | { ok: false; normPath: string; error: string }
> {
  const normPath = normalizeWorkspacePath(rawPath);
  const pre = await workspace.readFile({
    path: rawPath,
    offsetLine: 1,
    limitLines: 1_000_000,
    withHashlines: false,
    forCheckpoint: true,
  });
  const effectiveReadToken =
    typeof explicitToken === 'string' && explicitToken.length > 0
      ? explicitToken
      : readTokens.get(normPath);
  if (pre.ok && !effectiveReadToken) {
    return {
      ok: false,
      normPath,
      error: `[GUARD:read-before-write-lock] Must call read_file on existing file "${rawPath}" before overwriting it with write_file.`,
    };
  }
  return { ok: true, normPath, readToken: effectiveReadToken, pre };
}

export function resolveReadTokenForEdit(
  rawPath: string,
  explicitToken: unknown,
  readTokens: Map<string, string>,
):
  | { ok: true; normPath: string; readToken: string }
  | { ok: false; normPath: string; error: string } {
  const normPath = normalizeWorkspacePath(rawPath);
  const effectiveReadToken =
    typeof explicitToken === 'string' && explicitToken.length > 0
      ? explicitToken
      : readTokens.get(normPath);
  if (!effectiveReadToken) {
    return {
      ok: false,
      normPath,
      error: `[GUARD:read-before-write-lock] Must call read_file on "${rawPath}" before editing it.`,
    };
  }
  return { ok: true, normPath, readToken: effectiveReadToken };
}
