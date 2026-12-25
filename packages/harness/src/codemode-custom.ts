import type {
  CodemodeExecutionResult,
  CodemodeJournalEntry,
  CodemodePresetId,
  CodemodeToolSpec
} from '@osmat/protocol';
import { stableJson } from './agent-tools.js';
import {
  type PriorJournalSeed,
  type ToolHandlerMap,
  buildDefaultCodemodeHandlers,
  findClosestToolSuggestion,
  getDefaultCodemodeTools,
  parseSpecWeightGrams
} from './codemode.js';

export interface CustomCodemodeOptions {
  maxToolCalls?: number;
  simulateCrashReplay?: boolean;
  timeoutMs?: number;
}

const MAX_CONSOLE_LINES = 20;
const MAX_CONSOLE_LINE_CHARS = 240;

const FORBIDDEN_IDENTIFIER_RE =
  /\b(import|eval|Function|AsyncFunction|GeneratorFunction|AsyncGeneratorFunction|Reflect|WebAssembly|Worker|SharedWorker|XMLHttpRequest|WebSocket|localStorage|sessionStorage|indexedDB|setTimeout|setInterval|setImmediate|queueMicrotask|MessageChannel|BroadcastChannel|FinalizationRegistry|WeakRef|AbortSignal|AbortController)\b/;

const FORBIDDEN_ESCAPE_RE =
  /__proto__|\bconstructor\b|\b(?:getPrototypeOf|setPrototypeOf|__defineGetter__|__defineSetter__|__lookupGetter__|__lookupSetter__|getOwnPropertyDescriptor|getOwnPropertyDescriptors)\b/;

type SandboxAsyncFn = (...args: unknown[]) => Promise<unknown>;
const AsyncFunctionProto = Object.getPrototypeOf(async function () {}) as object;
const GeneratorFunctionProto = Object.getPrototypeOf(function* () {}) as object;
const AsyncGeneratorFunctionProto = Object.getPrototypeOf(async function* () {}) as object;
const AsyncFunctionCtor = (AsyncFunctionProto as { constructor: new (...args: string[]) => SandboxAsyncFn }).constructor;

function createSandboxSecurityError(message: string): Error {
  const err = new Error(message);
  err.name = 'SecurityError';
  return err;
}

let activeSandboxLockDepth = 0;
let savedCtorDescriptors: Array<{ proto: object; desc: PropertyDescriptor | undefined }> = [];

function enterSandboxIntrinsicLock(): void {
  activeSandboxLockDepth += 1;
  if (activeSandboxLockDepth > 1) return;
  const protos = [Function.prototype, AsyncFunctionProto, GeneratorFunctionProto, AsyncGeneratorFunctionProto];
  savedCtorDescriptors = protos.map((proto) => ({
    proto,
    desc: Object.getOwnPropertyDescriptor(proto, 'constructor'),
  }));
  const guardDesc: PropertyDescriptor = {
    configurable: true,
    enumerable: false,
    get() {
      throw createSandboxSecurityError('Dynamic Function constructor escape rejected by Osmat Codemode sandbox.');
    },
    set() {
      throw createSandboxSecurityError('Cannot mutate Function constructor inside Osmat Codemode sandbox.');
    },
  };
  for (const proto of protos) {
    try { Object.defineProperty(proto, 'constructor', guardDesc); } catch { /* ignore */ }
  }
}

function exitSandboxIntrinsicLock(): void {
  if (activeSandboxLockDepth <= 0) return;
  activeSandboxLockDepth -= 1;
  if (activeSandboxLockDepth > 0) return;
  for (const { proto, desc } of savedCtorDescriptors) {
    if (desc) {
      try { Object.defineProperty(proto, 'constructor', desc); } catch { /* ignore */ }
    }
  }
  savedCtorDescriptors = [];
}

const PRESET_SOURCES: Record<CodemodePresetId, string> = {
  sku_unit_price_compare: [
    "// Multi-platform SKU unit-price comparator (¥/100g exact cent math)",
    "const platforms = ['taobao', 'jd', 'pdd'];",
    'const allSkus = [];',
    'for (const platform of platforms) {',
    "  const batch = await tools.commerce_fetch_sku({ platform, keyword: '有机纯燕麦片' });",
    '  allSkus.push(...batch);',
    '}',
    'const ranked = allSkus',
    '  .map((item) => {',
    '    const totalGrams = parseSpecWeightGrams(item.spec);',
    '    const netCents = Math.round(item.listPriceYuan * 100) - Math.round(item.couponYuan * 100);',
    '    const exactPer100g = netCents / totalGrams;',
    '    const unitPricePer100g = Number(exactPer100g.toFixed(2));',
    '    return {',
    '      skuId: item.skuId, platform: item.platform, title: item.title, spec: item.spec,',
    '      totalGrams, netPriceYuan: netCents / 100, unitPricePer100g,',
    '      unitLabel: `¥${unitPricePer100g.toFixed(2)}/100g`, exactPer100g',
    '    };',
    '  })',
    '  .sort((a, b) => a.exactPer100g - b.exactPer100g)',
    '  .slice(0, 3)',
    '  .map(({ exactPer100g, ...clean }, idx) => ({ rank: idx + 1, ...clean }));',
    'console.log(`Evaluated ${allSkus.length} SKUs; #1 ${ranked[0].skuId} (${ranked[0].unitLabel})`);',
    "return { evaluatedSkus: allSkus.length, metric: '¥/100g', top3: ranked };"
  ].join('\n'),

  vscreen_scroll_anchor: [
    '// Isolated VirtualDisplay scroll + popup auto-dismiss anchor locator',
    'let popupsDismissed = 0;',
    'const maxAttempts = 8;',
    'for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {',
    "  const snap = await tools.ui_compact_query({ surface: 'vscreen', attempt });",
    '  if (snap.popup) {',
    '    await tools.tap_norm_anchor({ x: snap.popup.closeNorm[0], y: snap.popup.closeNorm[1], target: snap.popup.id });',
    '    popupsDismissed += 1;',
    '    console.log(`Dismissed popup "${snap.popup.id}" on attempt #${attempt}`);',
    '  }',
    "  const hit = snap.nodes.find((node) => node.id === 'chapter_04');",
    '  if (hit) {',
    '    console.log(`Located ${hit.id} at [${hit.anchorNorm[0]}, ${hit.anchorNorm[1]}]`);',
    '    return {',
    '      matched: true, chapterId: hit.id, title: hit.label, anchorNorm: hit.anchorNorm,',
    '      attemptsUsed: attempt, maxAttempts, popupsDismissed',
    '    };',
    '  }',
    "  await tools.ui_scroll_vscreen({ direction: 'down', distanceNorm: 0.6, step: attempt });",
    '}',
    'return { matched: false, popupsDismissed };'
  ].join('\n'),

  typo_proxy_guard: [
    '// Intentional camelCase hallucination blocked by Levenshtein Proxy guard',
    "console.log('Testing guarded Proxy against camelCase tool typo...');",
    "const snap = await tools.uiCompactQuery({ surface: 'vscreen', attempt: 1 });",
    'return snap;'
  ].join('\n')
};

export function getPresetCodemodeSource(presetId: CodemodePresetId): string {
  return PRESET_SOURCES[presetId];
}

function decodeJsEscapes(source: string): string {
  return source
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _m;
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function inspectForbiddenSyntax(code: string): string | null {
  for (const candidate of [code, decodeJsEscapes(code)]) {
    const idMatch = FORBIDDEN_IDENTIFIER_RE.exec(candidate);
    if (idMatch?.[1]) {
      return `SecurityError: Forbidden capability identifier "${idMatch[1]}" rejected by Osmat Codemode sandbox.`;
    }
    const escapeMatch = FORBIDDEN_ESCAPE_RE.exec(candidate);
    if (escapeMatch?.[0]) {
      return `SecurityError: Prototype or constructor escape "${escapeMatch[0].trim()}" rejected by Osmat Codemode sandbox.`;
    }
  }
  return null;
}

function formatConsoleArg(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function createBoundedConsole(sink: string[], silent = false): Record<string, (...args: unknown[]) => void> {
  const record = (...args: unknown[]): void => {
    if (silent || sink.length >= MAX_CONSOLE_LINES) return;
    const raw = args.map(formatConsoleArg).join(' ');
    const bounded = raw.length > MAX_CONSOLE_LINE_CHARS ? `${raw.slice(0, MAX_CONSOLE_LINE_CHARS - 3)}...` : raw;
    sink.push(bounded);
  };
  const protoFree = Object.create(null) as Record<string, (...args: unknown[]) => void>;
  protoFree.log = record;
  protoFree.info = record;
  protoFree.warn = record;
  protoFree.error = record;
  return Object.freeze(protoFree);
}

export function createAsyncGuardedToolsProxy(params: {
  specs: CodemodeToolSpec[];
  handlers: ToolHandlerMap;
  journalOut: CodemodeJournalEntry[];
  maxToolCalls: number;
  priorJournal?: ReadonlyMap<number, PriorJournalSeed>;
  isDisposed?: () => boolean;
  onFatalError?: (err: Error) => void;
}): Record<string, (args?: Record<string, unknown>) => Promise<unknown>> {
  const { specs, handlers, journalOut, maxToolCalls, priorJournal, isDisposed, onFatalError } = params;
  const specByName = new Map(specs.map((s) => [s.name, s]));
  const knownNames = specs.map((s) => s.name);
  const backing = Object.freeze(Object.create(null) as Record<string, unknown>);
  let seqCounter = 0;

  return new Proxy(backing, {
    get(_target, prop) {
      if (typeof prop === 'symbol') return undefined;
      if (prop === 'constructor' || prop === '__proto__' || prop === 'prototype') {
        throw createSandboxSecurityError(`Prototype or constructor escape "${prop}" rejected by Osmat Codemode sandbox.`);
      }
      const spec = specByName.get(prop);
      const handler = handlers[prop];
      if (!spec || !handler) {
        const suggestion = findClosestToolSuggestion(prop, knownNames);
        throw new TypeError(`tools.${prop} does not exist.${suggestion ? ` Did you mean tools.${suggestion}?` : ''}`);
      }
      return async (rawArgs: Record<string, unknown> = {}): Promise<unknown> => {
        if (isDisposed?.()) {
          throw new Error('TimeoutError: Codemode sandbox disposed after timeout');
        }
        if (seqCounter >= maxToolCalls) {
          const budgetErr = new RangeError(`Codemode call budget exceeded (max ${maxToolCalls})`);
          onFatalError?.(budgetErr);
          throw budgetErr;
        }
        const seq = ++seqCounter;
        const safeArgs = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
        const argsPreview = JSON.stringify(safeArgs);
        const cached = priorJournal?.get(seq);
        if (cached && cached.toolName === prop && (cached.argsKey === undefined || cached.argsKey === stableJson(safeArgs))) {
          journalOut.push({
            seq, toolName: prop, argsPreview, replayedFromJournal: true,
            replaySafety: spec.replaySafety, durationMs: 0.4, resultPreview: cached.resultPreview
          });
          return cached.result;
        }
        const { result, durationMs } = handler(safeArgs);
        const serialized = JSON.stringify(result);
        const resultPreview = serialized.length > 96 ? `${serialized.slice(0, 93)}...` : serialized;
        journalOut.push({
          seq, toolName: prop, argsPreview, replayedFromJournal: false,
          replaySafety: spec.replaySafety, durationMs, resultPreview
        });
        return result;
      };
    },
    set() { throw new TypeError('Cannot mutate locked-down codemode tools surface.'); },
    deleteProperty() { throw new TypeError('Cannot delete properties from locked-down codemode tools surface.'); },
    defineProperty() { throw new TypeError('Cannot define properties on locked-down codemode tools surface.'); }
  }) as Record<string, (args?: Record<string, unknown>) => Promise<unknown>>;
}

function buildCustomTelemetry(
  code: string,
  finalOutput: string,
  journalCount: number,
  totalDurationMs: number
): CodemodeExecutionResult['telemetry'] {
  const classicReactTurns = Math.max(2, journalCount * 2 + 1);
  const classicContextTokens = Math.max(2200, journalCount * 2800 + 2200);
  const classicEstimatedLatencyMs = Math.max(2800, journalCount * 1750 + 1800);
  const codemodeContextTokens = Math.max(24, Math.ceil((code.length + finalOutput.length) / 4));
  const contextSavedPct = Number(
    Math.max(0, Math.min(99.5, ((classicContextTokens - codemodeContextTokens) / classicContextTokens) * 100)).toFixed(1)
  );
  const latencySavedPct = Number(
    Math.max(0, Math.min(99.5, ((classicEstimatedLatencyMs - (950 + totalDurationMs)) / classicEstimatedLatencyMs) * 100)).toFixed(1)
  );
  return {
    classicReactTurns, classicContextTokens, classicEstimatedLatencyMs,
    codemodeTurns: 1, codemodeContextTokens, contextSavedPct, latencySavedPct
  };
}

function formatFinalOutput(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  return value !== null && typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
}

async function runWithTimeout<T>(work: () => Promise<T>, timeoutMs: number, onTimeout: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const workPromise = work();
  // Absorb late rejections after a timeout race so losing runners never trigger UnhandledRejection.
  workPromise.catch(() => {});
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      const err = new Error(`Codemode script exceeded ${timeoutMs}ms timeout`);
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function executeCustomCodemodeScript(
  code: string,
  options?: CustomCodemodeOptions
): Promise<CodemodeExecutionResult> {
  const warmStartMs = 1.4;
  const maxToolCalls = Math.max(0, Math.min(64, Math.floor(options?.maxToolCalls ?? 24)));
  const timeoutMs = Math.max(10, Math.min(15_000, Math.floor(options?.timeoutMs ?? 1500)));
  const consoleLogs: string[] = [];
  const journal: CodemodeJournalEntry[] = [];

  const securityHint = inspectForbiddenSyntax(code);
  if (securityHint) {
    const blockedOutput = 'Blocked by Codemode static security gate before execution.';
    return {
      ok: false, executedCode: code, consoleLogs, warmStartMs, totalDurationMs: warmStartMs,
      journal, finalOutput: blockedOutput, errorHint: securityHint,
      telemetry: buildCustomTelemetry(code, blockedOutput, 0, warmStartMs)
    };
  }

  const SHADOWED_GLOBALS = [
    'window', 'document', 'globalThis', 'self', 'process', 'fetch', 'global',
    'Function', 'Reflect', 'Proxy', 'WebAssembly', 'Buffer', 'require', 'module', 'exports',
    'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval',
    'queueMicrotask', 'MessageChannel', 'BroadcastChannel', 'FinalizationRegistry', 'WeakRef',
    'AbortSignal', 'AbortController',
  ] as const;
  const UNDEFINED_SHADOW_ARGS = new Array<undefined>(SHADOWED_GLOBALS.length).fill(undefined);

  let runner: SandboxAsyncFn;
  try {
    runner = new AsyncFunctionCtor(
      'tools', 'console', 'parseSpecWeightGrams',
      ...SHADOWED_GLOBALS,
      `"use strict";\nreturn (async () => {\n${code}\n})();`
    );
  } catch (err) {
    const errorHint = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    const syntaxOut = 'Codemode script failed syntax compilation.';
    return {
      ok: false, executedCode: code, consoleLogs, warmStartMs, totalDurationMs: warmStartMs,
      journal, finalOutput: syntaxOut, errorHint,
      telemetry: buildCustomTelemetry(code, syntaxOut, 0, warmStartMs)
    };
  }

  const runLockedWithTimeout = async (
    proxy: Record<string, (args?: Record<string, unknown>) => Promise<unknown>>,
    con: Record<string, (...args: unknown[]) => void>,
    onTimeout: () => void
  ): Promise<unknown> => {
    enterSandboxIntrinsicLock();
    let lockReleased = false;
    const releaseLock = (): void => {
      if (lockReleased) return;
      lockReleased = true;
      exitSandboxIntrinsicLock();
    };
    try {
      return await runWithTimeout(
        async () => {
          try {
            const rawOut = await runner.call(undefined, proxy, con, parseSpecWeightGrams, ...UNDEFINED_SHADOW_ARGS);
            // Force eager serialization inside the lock so user-crafted thenables/getters cannot execute after lock exit.
            if (rawOut !== null && (typeof rawOut === 'object' || typeof rawOut === 'function')) {
              return JSON.parse(JSON.stringify(rawOut)) as unknown;
            }
            return rawOut;
          } finally {
            releaseLock();
          }
        },
        timeoutMs,
        onTimeout
      );
    } finally {
      releaseLock();
    }
  };

  const specs = getDefaultCodemodeTools();
  let priorJournal: Map<number, PriorJournalSeed> | undefined;

  if (options?.simulateCrashReplay) {
    const dryJournal: CodemodeJournalEntry[] = [];
    const seedResults = new Map<number, unknown>();
    const seedArgsKeys = new Map<number, string>();
    const specByName = new Map(specs.map((s) => [s.name, s]));
    const dryBoundaryErr = new Error('Codemode dry pass stopped before unsafe tool.');
    let dryStoppedBeforeUnsafe = false;
    let seedSeq = 0;
    let dryDisposed = false;
    const recordingHandlers: ToolHandlerMap = {};
    for (const [name, fn] of Object.entries(buildDefaultCodemodeHandlers())) {
      const isUnsafe = specByName.get(name)?.replaySafety === 'unsafe';
      recordingHandlers[name] = (args) => {
        if (dryStoppedBeforeUnsafe || isUnsafe) {
          dryStoppedBeforeUnsafe = true;
          throw dryBoundaryErr;
        }
        seedSeq += 1;
        const out = fn(args);
        seedArgsKeys.set(seedSeq, stableJson(args));
        seedResults.set(seedSeq, out.result);
        return out;
      };
    }
    const dryProxy = createAsyncGuardedToolsProxy({
      specs, handlers: recordingHandlers, journalOut: dryJournal, maxToolCalls, isDisposed: () => dryDisposed
    });
    const silentConsole = createBoundedConsole([], true);
    try {
      await runLockedWithTimeout(dryProxy, silentConsole, () => { dryDisposed = true; });
    } catch {
      // Dry pass may stop at an unsafe boundary or fail on intentional error scripts; replay completed safe prefix.
    }
    if (dryJournal.length > 0) {
      const checkpointLimit = dryStoppedBeforeUnsafe ? dryJournal.length : Math.max(1, dryJournal.length - 1);
      priorJournal = new Map<number, PriorJournalSeed>();
      for (const entry of dryJournal) {
        if (entry.seq <= checkpointLimit) {
          priorJournal.set(entry.seq, {
            seq: entry.seq, toolName: entry.toolName, argsKey: seedArgsKeys.get(entry.seq),
            result: seedResults.get(entry.seq), resultPreview: entry.resultPreview
          });
        }
      }
    }
  }

  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let disposed = false;
  let fatalSandboxError: Error | null = null;
  const safeConsole = createBoundedConsole(consoleLogs);
  const toolsProxy = createAsyncGuardedToolsProxy({
    specs,
    handlers: buildDefaultCodemodeHandlers(),
    journalOut: journal,
    maxToolCalls,
    priorJournal,
    isDisposed: () => disposed,
    onFatalError: (err) => { fatalSandboxError = err; }
  });

  try {
    const rawValue = await runLockedWithTimeout(toolsProxy, safeConsole, () => { disposed = true; });
    if (fatalSandboxError) throw fatalSandboxError;

    const elapsedWall = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
    const journalMs = journal.reduce((sum, item) => sum + item.durationMs, 0);
    const totalDurationMs = Number((warmStartMs + Math.max(elapsedWall, journalMs)).toFixed(2));
    const finalOutput = formatFinalOutput(rawValue);

    return {
      ok: true, executedCode: code, consoleLogs, warmStartMs, totalDurationMs, journal, finalOutput,
      telemetry: buildCustomTelemetry(code, finalOutput, journal.length, totalDurationMs)
    };
  } catch (err) {
    const effectiveErr = fatalSandboxError ?? err;
    const errorHint = effectiveErr instanceof Error ? `${effectiveErr.name}: ${effectiveErr.message}` : String(effectiveErr);
    const elapsedWall = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
    const journalMs = journal.reduce((sum, item) => sum + item.durationMs, 0);
    const totalDurationMs = Number((warmStartMs + Math.max(elapsedWall, journalMs)).toFixed(2));
    const haltedOut = 'Blocked or halted by Osmat Codemode sandbox guard.';

    return {
      ok: false, executedCode: code, consoleLogs, warmStartMs, totalDurationMs,
      journal, finalOutput: haltedOut, errorHint,
      telemetry: buildCustomTelemetry(code, haltedOut, journal.length, totalDurationMs)
    };
  }
}
