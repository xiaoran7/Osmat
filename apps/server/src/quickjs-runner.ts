/**
 * Real `quickjs-wasi` WASM Sandbox Runner (`v0.4.0` M1 Server Core).
 * Enforces 64 MiB WASM heap cap, zero-Atomics interrupt callback, wall-clock timeout,
 * and 50-microtask (`JOBS_PER_POLL = 50`) pending job polling without VM re-entrancy.
 * Author: Tanner
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Intrinsics, JSException, type JSValueHandle, MAX_STACK_SIZE, QuickJS, type QuickJSOptions, type Snapshot,
} from 'quickjs-wasi';
import type {
  CodemodeExecutionResult, CodemodeJournalEntry, CodemodeToolSpec,
  DeclarativeMemoryStorePort, ExtendedHostToolHandlers, FileCheckpointRecord, WorkspaceOperations,
  WorkspaceEditResult, WorkspaceReadResult, WorkspaceWriteResult,
} from '@osmat/protocol';
import {
  MAX_CHECKPOINT_CACHE_CHARS, buildUnifiedDiffPatch, getDefaultCodemodeTools,
  normalizeWorkspacePath, parseSpecWeightGrams, stableJson,
} from '@osmat/harness';
import {
  buildCodemodeTelemetry,
  describeInterruptError,
  formatCaughtInterruptError,
  waitForHost,
} from './quickjs-interrupt.js';

export interface QuickJsCodemodeOptions {
  maxToolCalls?: number;
  timeoutMs?: number;
  simulateCrashReplay?: boolean;
  workspace?: WorkspaceOperations;
  initialStore?: Record<string, unknown>;
  productionOnly?: boolean;
  signal?: AbortSignal;
  hostHandlers?: ExtendedHostToolHandlers;
  memoryStore?: DeclarativeMemoryStorePort | null;
  sessionId?: string;
  readTokensByPath?: Map<string, string>;
  onFileModified?: (relPath: string) => void;
}

const WASM_HEAP_LIMIT_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 3_000;
const JOBS_PER_POLL = 50;
const MAX_INSTRUCTION_POLLS = 50_000_000;
const MAX_CONSOLE_LINES = 24;
const MAX_CONSOLE_CHARS = 240;
const MAX_TEXT_OUTPUT_BYTES = 256 * 1024;
const MAX_TEXT_OUTPUT_ENTRIES = 2_048;
const MAX_TOOL_ARGS_BYTES = 256 * 1024;

type CompiledWasmModule = NonNullable<QuickJSOptions['wasm']>;
let cachedWasmModule: Promise<CompiledWasmModule> | null = null;

interface QuickJsSnapshotTemplate {
  wasm: CompiledWasmModule;
  snapshot: Snapshot;
  preludeToken: number;
  wasmFingerprint: string;
}

interface PooledWarmVm {
  vm: QuickJS;
  setInterrupt: (fn: () => boolean) => void;
}

const WARM_POOL_TARGET = 2;
const WARM_POOL_IDLE_EVICT_MS = 120_000;
let cachedSnapshotTemplate: Promise<QuickJsSnapshotTemplate> | null = null;
const warmVmPool: PooledWarmVm[] = [];
let warmPoolReplenishTimer: ReturnType<typeof setTimeout> | null = null;
let warmPoolReplenishing = false;
let warmPoolIdleTimer: ReturnType<typeof setTimeout> | null = null;
let warmPoolDisposed = false;
let warmPoolEpoch = 0;

function drainWarmVmPool(): void {
  while (warmVmPool.length > 0) {
    try { warmVmPool.pop()!.vm.dispose(); } catch { /* ignore */ }
  }
}

export function disposeQuickJsWarmPool(): void {
  warmPoolDisposed = true;
  warmPoolEpoch += 1;
  if (warmPoolReplenishTimer !== null) { clearTimeout(warmPoolReplenishTimer); warmPoolReplenishTimer = null; }
  if (warmPoolIdleTimer !== null) { clearTimeout(warmPoolIdleTimer); warmPoolIdleTimer = null; }
  drainWarmVmPool();
}

function resetWarmPoolIdleTimer(): void {
  if (warmPoolIdleTimer !== null) clearTimeout(warmPoolIdleTimer);
  if (warmVmPool.length === 0) { warmPoolIdleTimer = null; return; }
  warmPoolIdleTimer = setTimeout(() => {
    warmPoolIdleTimer = null;
    drainWarmVmPool();
  }, WARM_POOL_IDLE_EVICT_MS);
  warmPoolIdleTimer.unref?.();
}

function resolveQuickJsWasmPath(): string {
  const sibling = join(dirname(fileURLToPath(import.meta.url)), 'quickjs.wasm');
  if (existsSync(sibling)) return sibling;
  return createRequire(import.meta.url).resolve('quickjs-wasi/quickjs.wasm');
}

function loadQuickJsWasmModule(): Promise<CompiledWasmModule> {
  if (!cachedWasmModule) {
    const wasmPath = resolveQuickJsWasmPath();
    const wasmApi = (globalThis as unknown as { WebAssembly?: { compile(b: Uint8Array): Promise<CompiledWasmModule> } }).WebAssembly;
    cachedWasmModule = readFile(wasmPath)
      .then((bytes) => (wasmApi ? wasmApi.compile(bytes) : (bytes as CompiledWasmModule)))
      .catch((err) => { cachedWasmModule = null; throw err; });
  }
  return cachedWasmModule;
}

async function getQuickJsSnapshotTemplate(): Promise<QuickJsSnapshotTemplate> {
  if (!cachedSnapshotTemplate) {
    cachedSnapshotTemplate = (async () => {
      const wasm = await loadQuickJsWasmModule();
      const tmplVm = await QuickJS.create({
        wasm,
        memoryLimit: WASM_HEAP_LIMIT_BYTES,
        maxStackSize: MAX_STACK_SIZE,
        wasi: discardOutput,
        intrinsics: Intrinsics.ALL & ~Intrinsics.WEAK_REF,
      });
      try {
        const versions = tmplVm.versions;
        const wasmFingerprint = `quickjs-wasi@${versions['quickjs-wasi'] ?? '3.6.2'};quickjs@${versions.quickjs ?? 'ng'};heap=${WASM_HEAP_LIMIT_BYTES};stack=${MAX_STACK_SIZE}`;
        const preludeFn = tmplVm.evalCode(GUEST_PRELUDE, 'osmat-prelude.js');
        const preludeToken = tmplVm.exportHandle(preludeFn);
        tmplVm.runGC();
        const snapshot = tmplVm.snapshot();
        preludeFn.dispose();
        return { wasm, snapshot, preludeToken, wasmFingerprint };
      } finally {
        tmplVm.dispose();
      }
    })().catch((err) => {
      cachedSnapshotTemplate = null;
      throw err;
    });
  }
  return cachedSnapshotTemplate;
}

async function createWarmRestoredVm(tmpl: QuickJsSnapshotTemplate): Promise<PooledWarmVm> {
  let activeInterrupt: () => boolean = () => false;
  const vm = await QuickJS.restore(tmpl.snapshot, {
    wasm: tmpl.wasm,
    memoryLimit: WASM_HEAP_LIMIT_BYTES,
    maxStackSize: MAX_STACK_SIZE,
    interruptHandler: () => activeInterrupt(),
    wasi: discardOutput,
  });
  return {
    vm,
    setInterrupt: (fn: () => boolean) => { activeInterrupt = fn; },
  };
}

function scheduleWarmPoolReplenish(tmpl: QuickJsSnapshotTemplate): void {
  if (warmPoolDisposed || warmPoolReplenishing || warmPoolReplenishTimer !== null || warmVmPool.length >= WARM_POOL_TARGET) return;
  const epoch = warmPoolEpoch;
  warmPoolReplenishTimer = setTimeout(() => {
    warmPoolReplenishTimer = null;
    if (warmPoolDisposed || epoch !== warmPoolEpoch || warmPoolReplenishing) return;
    warmPoolReplenishing = true;
    void (async () => {
      try {
        while (!warmPoolDisposed && epoch === warmPoolEpoch && warmVmPool.length < WARM_POOL_TARGET) {
          try {
            const restored = await createWarmRestoredVm(tmpl);
            if (warmPoolDisposed || epoch !== warmPoolEpoch || warmVmPool.length >= WARM_POOL_TARGET) {
              try { restored.vm.dispose(); } catch { /* ignore */ }
              break;
            }
            warmVmPool.push(restored);
          } catch {
            break;
          }
        }
        if (!warmPoolDisposed && epoch === warmPoolEpoch) resetWarmPoolIdleTimer();
      } finally {
        warmPoolReplenishing = false;
      }
    })();
  }, 0);
  warmPoolReplenishTimer.unref?.();
}

async function acquireWarmVm(tmpl: QuickJsSnapshotTemplate, interruptFn: () => boolean): Promise<QuickJS> {
  warmPoolDisposed = false;
  const pooled = warmVmPool.pop();
  resetWarmPoolIdleTimer();
  scheduleWarmPoolReplenish(tmpl);
  if (pooled) {
    pooled.setInterrupt(interruptFn);
    return pooled.vm;
  }
  const fresh = await createWarmRestoredVm(tmpl);
  fresh.setInterrupt(interruptFn);
  return fresh.vm;
}

function discardOutput(memory: { readonly buffer: ArrayBufferLike }) {
  return {
    fd_write(_fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number {
      const view = new DataView(memory.buffer);
      let written = 0;
      for (let i = 0; i < iovsLen; i += 1) written += view.getUint32(iovsPtr + i * 8 + 4, true);
      view.setUint32(nwrittenPtr, written, true);
      return 0;
    },
  };
}

const GUEST_PRELUDE = `(function(bridge, toolNamesJson, storeJson) {
  "use strict";
  const toolNames = JSON.parse(toolNamesJson), pending = new Map(), storeMap = new Map(Object.entries(JSON.parse(storeJson)).map(([k, v]) => [k, JSON.stringify(v)]));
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
      bridge("call", id, name, encoded);
      pending.set(id, { resolve, reject });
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
      if (!ok) { entry.reject(payloadJson.startsWith("TypeError: ") ? new TypeError(payloadJson.slice(11)) : new Error(payloadJson)); return; }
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

interface HostToolEntry {
  spec: CodemodeToolSpec;
  invoke: (args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
}

const mkSku = (skuId: string, platform: string, title: string, spec: string, listPriceYuan: number, couponYuan: number) => ({ skuId, platform, title, spec, listPriceYuan, couponYuan });
const SKU_DATA: Record<string, Array<Record<string, unknown>>> = {
  taobao: [mkSku('TB-101', 'taobao', '桂格有机纯燕麦片双袋装', '500g*2袋', 29.9, 5), mkSku('TB-102', 'taobao', '西麦高纤即食燕麦家庭桶', '1.5kg', 36.8, 6), mkSku('TB-103', 'taobao', '欧扎克纯燕麦便携装', '250g*4', 31.5, 4), mkSku('TB-104', 'taobao', '皇室澳洲进口快熟燕麦', '400g*3罐', 39.9, 8), mkSku('TB-105', 'taobao', '农科院胚芽燕麦片礼盒', '600g*2盒', 34.0, 3)],
  jd: [mkSku('JD-201', 'jd', '桂格醇香燕麦量贩装', '1kg*2袋', 42.9, 10), mkSku('JD-202', 'jd', '西麦有机纯燕麦罐装', '750g', 22.8, 3), mkSku('JD-203', 'jd', '卡尔顿烘焙燕麦脆片', '350g*4袋', 38.5, 5), mkSku('JD-204', 'jd', '捷森进口全谷物燕麦', '500g*3罐', 44.0, 9), mkSku('JD-205', 'jd', '北大荒黑土地纯燕麦', '2.5kg', 45.9, 8)],
  pdd: [mkSku('PDD-301', 'pdd', '阴山优麦有机裸燕麦片', '500g*2袋', 21.9, 4), mkSku('PDD-302', 'pdd', '张家口坝上高寒裸燕麦', '1.2kg', 24.5, 5), mkSku('PDD-303', 'pdd', '塞北雪全胚芽即食燕麦', '900g*2桶', 31.8, 6), mkSku('PDD-304', 'pdd', '轻食代餐纯燕麦小袋装', '300g*5袋', 28.9, 3), mkSku('PDD-305', 'pdd', '高原有机钢切燕麦粒', '800g', 23.6, 2)],
};

const makeSpec = (name: string, replaySafety: 'safe' | 'unsafe' = 'safe', namespace: CodemodeToolSpec['namespace'] = 'core'): CodemodeToolSpec =>
  ({ name, namespace, description: name, inputType: 'Record<string, unknown>', outputType: 'unknown', jsonSchemaBytes: 540, replaySafety });

let CACHED_STATIC_TOOLS: Map<string, HostToolEntry> | null = null;
let CACHED_STATIC_TOOL_NAMES_JSON: string | null = null;

function getStaticHostTools(): Map<string, HostToolEntry> {
  if (CACHED_STATIC_TOOLS) return CACHED_STATIC_TOOLS;
  const map = new Map<string, HostToolEntry>();
  const defaults = getDefaultCodemodeTools();
  const byName = new Map(defaults.map((d) => [d.name, d]));
  const specOf = (n: string) => byName.get(n) ?? makeSpec(n);
  const queryVScreen = async (args: Record<string, unknown>) => {
    const attempt = typeof args.attempt === 'number' ? args.attempt : 1;
    if (attempt === 1) return { popup: { id: 'daily_checkin_modal', closeNorm: [0.89, 0.16] }, nodes: [] };
    if (attempt === 3) return { popup: { id: 'study_reminder_banner', closeNorm: [0.91, 0.22] }, nodes: [] };
    if (attempt >= 4) return { nodes: [{ id: 'chapter_04', label: '第4章 分布式一致性与幂等日志', anchorNorm: [0.52, 0.38] }] };
    return { nodes: [{ id: `chapter_0${attempt}`, label: `第${attempt}章 基础导论`, anchorNorm: [0.5, 0.72] }] };
  };

  map.set('commerce_fetch_sku', { spec: specOf('commerce_fetch_sku'), invoke: async (a) => (SKU_DATA[String(a.platform ?? 'taobao')] ?? []).map((x) => ({ ...x })) });
  map.set('magpie_SearchSku', { spec: makeSpec('magpie_SearchSku', 'safe', 'magpie'), invoke: async (a) => (SKU_DATA[String(a.platform ?? 'taobao')] ?? []).map((x) => ({ ...x, unitGrams: parseSpecWeightGrams(String(x.spec)) })) });
  map.set('ui_compact_query', { spec: specOf('ui_compact_query'), invoke: queryVScreen });
  map.set('mobile_VScreenDump', { spec: makeSpec('mobile_VScreenDump', 'safe', 'mobile'), invoke: queryVScreen });
  map.set('ui_scroll_vscreen', { spec: specOf('ui_scroll_vscreen'), invoke: async (a) => ({ scrolled: true, offsetNorm: Number(((Number(a.step) || 1) * 0.28).toFixed(2)) }) });
  map.set('tap_norm_anchor', { spec: specOf('tap_norm_anchor'), invoke: async (a) => ({ tapped: true, target: String(a.target ?? 'anchor') }) });
  map.set('media_transport', { spec: specOf('media_transport'), invoke: async (a) => ({ ok: true, trackTitle: String(a.action ?? 'next') }) });
  map.set('mobile_MediaControl', { spec: makeSpec('mobile_MediaControl', 'unsafe', 'mobile'), invoke: async (a) => ({ ok: true, trackTitle: String(a.action ?? 'next') }) });
  map.set('agenthub_preview', { spec: specOf('agenthub_preview'), invoke: async () => ({ status: 'ready', previewUrl: 'https://hub.example.internal' }) });
  map.set('agenthub_ListRunners', { spec: makeSpec('agenthub_ListRunners', 'safe', 'agenthub'), invoke: async () => [{ runnerId: 'runner-alpha', status: 'online' }, { runnerId: 'runner-beta', status: 'online' }] });
  map.set('memory_search', { spec: specOf('memory_search'), invoke: async (a) => [{ id: 'mem-01', summary: `Read-only memory match for ${String(a.query ?? 'osmat')}`, score: 0.94 }] });
  map.set('read_file', {
    spec: specOf('read_file'),
    invoke: async (a) => ({ content: `// workspace slice: ${String(a.path ?? 'index.ts')}`, totalLines: 1 }),
  });

  CACHED_STATIC_TOOLS = map;
  CACHED_STATIC_TOOL_NAMES_JSON = JSON.stringify([...map.keys()]);
  return map;
}

type HostOptions = QuickJsCodemodeOptions & { readTokensByPath: Map<string, string> };

function buildProductionHostTools(
  workspace: WorkspaceOperations,
  options: HostOptions,
): { toolsMap: Map<string, HostToolEntry>; toolNamesJson: string; checkpoints: FileCheckpointRecord[] } {
  const map = new Map<string, HostToolEntry>();
  const checkpoints: FileCheckpointRecord[] = [];
  const { hostHandlers: hh, readTokensByPath: tokens } = options;
  const tokenFor = (a: Record<string, unknown>, path: string) =>
    typeof a.readToken === 'string' && a.readToken ? a.readToken : tokens.get(normalizeWorkspacePath(path));
  const snapshot = (path: string) => workspace.readFile({ path, forCheckpoint: true });
  map.set('list_files', { spec: makeSpec('list_files', 'safe'), invoke: async (a) => workspace.listFiles(typeof a.subPath === 'string' ? a.subPath : undefined) });
  map.set('glob_files', {
    spec: makeSpec('glob_files', 'safe'),
    invoke: async (a, signal) => (hh?.globFiles ? hh.globFiles({ signal, pattern: String(a.pattern ?? '**/*'), subPath: typeof a.subPath === 'string' ? a.subPath : undefined }) : { files: (await workspace.listFiles(typeof a.subPath === 'string' ? a.subPath : undefined)).map((f) => f.path) }),
  });
  map.set('grep_search', {
    spec: makeSpec('grep_search', 'safe'),
    invoke: async (a, signal) => (hh?.grepSearch ? hh.grepSearch({ signal, query: String(a.query ?? ''), isRegex: Boolean(a.isRegex), subPath: typeof a.subPath === 'string' ? a.subPath : undefined, maxResults: typeof a.maxResults === 'number' ? a.maxResults : 50 }) : { matches: [], truncated: false }),
  });
  map.set('read_file', {
    spec: makeSpec('read_file', 'safe'),
    invoke: async (a) => workspace.readFile({
      path: String(a.path ?? ''),
      offsetLine: typeof a.offsetLine === 'number' ? a.offsetLine : typeof a.startLine === 'number' ? a.startLine : undefined,
      offsetByte: typeof a.offsetByte === 'number' ? a.offsetByte : undefined,
      limitLines: typeof a.limitLines === 'number' ? a.limitLines : undefined,
      withHashlines: Boolean(a.withHashlines),
    }),
  });
  let cmCpSeq = 0;
  const emitCodemodeCheckpoint = (filePath: string, existedBefore: boolean, beforeContent: string, afterContent: string): void => {
    const diff = buildUnifiedDiffPatch(filePath, beforeContent, afterContent, existedBefore);
    cmCpSeq += 1;
    const cp: FileCheckpointRecord = {
      checkpointId: `${options.sessionId ?? 'codemode'}-cmcp-${Date.now().toString(36)}-${cmCpSeq}`,
      sessionId: options.sessionId ?? 'codemode',
      filePath,
      existedBefore,
      existsAfter: true,
      beforeContent,
      afterContent,
      additions: diff.additions,
      deletions: diff.deletions,
      diffPatch: diff.patch,
      createdAt: new Date().toISOString(),
      rolledBack: false,
    };
    hh?.onCheckpointCreated?.(cp);
    checkpoints.push(cp);
  };
  map.set('write_file', {
    spec: makeSpec('write_file', 'unsafe'),
    invoke: async (a, signal) => {
      if (typeof a.content !== 'string') return { ok: false, error: 'write_file requires string content.' };
      const path = String(a.path ?? '');
      const readToken = tokenFor(a, path);
      const pre = await snapshot(path);
      signal.throwIfAborted();
      const isNotFound = !pre.ok && (pre.notFound === true || /\bENOENT\b/.test(pre.error ?? ''));
      const preReadUnavailable = !pre.ok && !isNotFound;
      const existedBefore = !isNotFound;
      if (existedBefore && !readToken) {
        return { ok: false, path, error: '[GUARD:read-before-write-lock] Must call read_file before overwriting ' + path };
      }
      // An empty token also rejects a file created between the snapshot and the workspace lock.
      const res = await workspace.writeFile({ path, content: a.content, readToken: readToken ?? '', signal });
      if (res.ok) {
        options.onFileModified?.(res.path);
        if (!preReadUnavailable && !pre.truncated && a.content.length <= MAX_CHECKPOINT_CACHE_CHARS) {
          emitCodemodeCheckpoint(res.path, existedBefore, pre.ok ? pre.content : '', a.content);
        }
      }
      return res;
    },
  });
  map.set('edit_file', {
    spec: makeSpec('edit_file', 'unsafe'),
    invoke: async (a, signal) => {
      const hasEdits = Array.isArray(a.edits) && a.edits.length > 0;
      if (hasEdits) {
        if (typeof a.startAnchor === 'string' || typeof a.endAnchor === 'string') {
          return { ok: false, error: 'edit_file cannot mix startAnchor/endAnchor with edits[].' };
        }
        for (const h of a.edits as unknown[]) {
          if (!h || typeof h !== 'object' || typeof (h as Record<string, unknown>).oldText !== 'string' || typeof (h as Record<string, unknown>).newText !== 'string') {
            return { ok: false, error: 'edit_file edits[] items must have string oldText and newText.' };
          }
        }
      } else if (typeof a.newText !== 'string') {
        return { ok: false, error: 'edit_file requires string newText or edits[].' };
      }
      const rawPath = String(a.path ?? '');
      const readToken = tokenFor(a, rawPath);
      if (!readToken) {
        return { ok: false, path: rawPath, error: '[GUARD:read-before-write-lock] Must call read_file before editing ' + rawPath };
      }
      const pre = await snapshot(rawPath);
      signal.throwIfAborted();
      const res = await workspace.editFile({
        path: rawPath,
        oldText: typeof a.oldText === 'string' ? a.oldText : undefined,
        newText: typeof a.newText === 'string' ? a.newText : '',
        replaceAll: typeof a.replaceAll === 'boolean' ? a.replaceAll : undefined,
        ...(hasEdits ? { edits: a.edits as Array<{ oldText: string; newText: string; replaceAll?: boolean }> } : {}),
        startAnchor: typeof a.startAnchor === 'string' ? a.startAnchor : undefined,
        endAnchor: typeof a.endAnchor === 'string' ? a.endAnchor : undefined,
        readToken, signal,
      });
      if (res.ok) {
        options.onFileModified?.(res.path);
        if (pre.ok && !pre.truncated) {
          const post = await snapshot(rawPath);
          if (post.ok && !post.truncated && post.content.length <= MAX_CHECKPOINT_CACHE_CHARS) {
            emitCodemodeCheckpoint(res.path, true, pre.content, post.content);
          }
        }
      }
      return res;
    },
  });
  map.set('web_fetch', {
    spec: makeSpec('web_fetch', 'safe'),
    invoke: async (a, signal) => (hh?.webFetch ? hh.webFetch({ signal, url: String(a.url ?? ''), maxChars: typeof a.maxChars === 'number' ? a.maxChars : 16_000 }) : { ok: false, error: 'web_fetch unavailable in this sandbox.' }),
  });
  map.set('memory_read', {
    spec: makeSpec('memory_read', 'safe'),
    invoke: async (a) => {
      if (!options.memoryStore) return { ok: true, entries: [] };
      const target = a.target === 'USER.md' ? 'USER.md' : 'MEMORY.md';
      return options.memoryStore.mutate({ action: 'read', target });
    },
  });
  // Keep workspace_* aliases pointing to the real tools for compatibility
  map.set('workspace_list_files', map.get('list_files')!);
  map.set('workspace_read_file', map.get('read_file')!);
  map.set('workspace_write_file', map.get('write_file')!);
  map.set('workspace_edit_file', map.get('edit_file')!);
  return { toolsMap: map, toolNamesJson: JSON.stringify([...map.keys()]), checkpoints };
}

function buildHostTools(options: HostOptions): { toolsMap: Map<string, HostToolEntry>; toolNamesJson: string; checkpoints: FileCheckpointRecord[] } {
  const { workspace } = options;
  if (options.productionOnly && workspace) {
    return buildProductionHostTools(workspace, options);
  }
  const staticMap = getStaticHostTools();
  if (!workspace) return { toolsMap: staticMap, toolNamesJson: CACHED_STATIC_TOOL_NAMES_JSON!, checkpoints: [] };

  const prod = buildProductionHostTools(workspace, options);
  const map = new Map(staticMap);
  for (const [name, entry] of prod.toolsMap) {
    if (name === 'read_file' || name.startsWith('workspace_')) map.set(name, entry);
  }
  return { toolsMap: map, toolNamesJson: JSON.stringify([...map.keys()]), checkpoints: prod.checkpoints };
}

interface ReplayEntry { name: string; args: string; result: unknown }

interface WasmPassParams {
  tmpl: QuickJsSnapshotTemplate; code: string; toolsMap: Map<string, HostToolEntry>; toolNamesJson: string;
  maxToolCalls: number; timeoutMs: number; initialStoreJson: string; signal: AbortSignal; callerSignal?: AbortSignal;
  deadlineMs: number;
  tokens: Map<string, string>;
  priorJournal?: ReadonlyMap<number, ReplayEntry>;
  dryJournal?: Map<number, ReplayEntry>;
}

interface WasmPassOutcome {
  ok: boolean; interrupted: boolean; wasmFingerprint: string;
  consoleLogs: string[]; journal: CodemodeJournalEntry[]; finalOutput: string; errorHint?: string;
  memoryTainted?: boolean; memoryTargets?: Array<'MEMORY.md' | 'USER.md'>;
}

async function runSingleWasmPass(params: WasmPassParams): Promise<WasmPassOutcome> {
  const { tmpl, code, toolsMap, toolNamesJson, maxToolCalls, timeoutMs, initialStoreJson,
    signal, callerSignal, deadlineMs, tokens, priorJournal, dryJournal } = params;
  let polls = 0, interrupted = false, seqCounter = 0;
  const shouldInterrupt = (): boolean => {
    if (signal.aborted || ++polls >= MAX_INSTRUCTION_POLLS || ((polls & 0x3f) === 0 && performance.now() >= deadlineMs)) {
      interrupted = true;
    }
    return interrupted;
  };
  const checkDeadline = () => {
    if (signal.aborted) {
      interrupted = true;
      throw new Error(describeInterruptError(callerSignal, timeoutMs, 'QuickJS execution interrupted'));
    }
    if (interrupted || performance.now() >= deadlineMs) {
      interrupted = true;
      throw new Error(describeInterruptError(callerSignal, timeoutMs, 'QuickJS execution exceeded'));
    }
  };

  const vm = await acquireWarmVm(tmpl, shouldInterrupt);

  const consoleLogs: string[] = [], textOutputs: string[] = [], journal: CodemodeJournalEntry[] = [];
  const outboundCalls: Array<{ id: number; name: string; argsJson: string }> = [];
  const memoryTargets = new Set<'MEMORY.md' | 'USER.md'>();
  let memoryTainted = false;
  let textOutputBytes = 0;
  let doneResult: { ok: boolean; payload?: string } | null = null;
  const { wasmFingerprint } = tmpl;
  const exports = vm._getExports();
  const haltedMsg = 'Blocked or halted by Osmat QuickJS-WASI sandbox guard.';
  const memoryTaintFields = (): Pick<WasmPassOutcome, 'memoryTainted' | 'memoryTargets'> =>
    memoryTainted
      ? { memoryTainted: true, ...(memoryTargets.size > 0 ? { memoryTargets: Array.from(memoryTargets) } : {}) }
      : {};
  const failOut = (errorHint: string, finalOutput = haltedMsg) => ({
    ok: false, interrupted, wasmFingerprint, consoleLogs, journal, finalOutput, errorHint, ...memoryTaintFields(),
  });

  const drainJobs = (): void => {
    let jobs = 0;
    while (exports.qjs_is_job_pending()) {
      if (exports.qjs_execute_pending_job() < 0) {
        if (shouldInterrupt()) interrupted = true;
        throw new Error(
          interrupted
            ? describeInterruptError(callerSignal, timeoutMs, 'QuickJS interrupted')
            : 'QuickJS promise job failed',
        );
      }
      if (++jobs % JOBS_PER_POLL === 0 && shouldInterrupt()) {
        throw new Error(describeInterruptError(callerSignal, timeoutMs, `QuickJS microtask loop interrupted after ${jobs} jobs`));
      }
    }
  };

  let bridgeH: JSValueHandle | undefined, apiH: JSValueHandle | undefined;
  let settleH: JSValueHandle | undefined, runH: JSValueHandle | undefined, stalledH: JSValueHandle | undefined;

  try {
    checkDeadline();
    bridgeH = vm.newFunction('__osmatBridge', (kindH, aH, bH, cH) => {
      const kind = kindH.toString();
      if (kind === 'call') {
        if (seqCounter + outboundCalls.length >= maxToolCalls) {
          throw new RangeError(`Codemode call budget exceeded (max ${maxToolCalls})`);
        }
        const argsJson = cH.isUndefined ? '{}' : cH.toString();
        if (Buffer.byteLength(argsJson, 'utf8') > MAX_TOOL_ARGS_BYTES) {
          throw new RangeError(`Codemode tool arguments exceeded ${MAX_TOOL_ARGS_BYTES} bytes`);
        }
        outboundCalls.push({ id: aH.toNumber(), name: bH.toString(), argsJson });
      } else if (kind === 'console' && !dryJournal && consoleLogs.length < MAX_CONSOLE_LINES) {
        const line = aH.toString();
        consoleLogs.push(line.length > MAX_CONSOLE_CHARS ? `${line.slice(0, MAX_CONSOLE_CHARS - 3)}...` : line);
      } else if (kind === 'text') {
        const chunk = aH.toString();
        const nextBytes = textOutputBytes + Buffer.byteLength(chunk, 'utf8');
        if (textOutputs.length >= MAX_TEXT_OUTPUT_ENTRIES || nextBytes > MAX_TEXT_OUTPUT_BYTES) {
          throw new RangeError(`Codemode text() output limit exceeded (max ${MAX_TEXT_OUTPUT_ENTRIES} entries, ${MAX_TEXT_OUTPUT_BYTES} bytes)`);
        }
        textOutputBytes = nextBytes;
        textOutputs.push(chunk);
      } else if (kind === 'done') doneResult = { ok: aH.toBoolean(), payload: bH === undefined || bH.isUndefined ? undefined : bH.toString() };
      return vm.undefined;
    });

    apiH = vm.withScope((s) => {
      const preludeFn = vm.importHandle(tmpl.preludeToken);
      return s.escape(vm.callFunction(preludeFn, vm.undefined, bridgeH!, vm.newString(toolNamesJson), vm.newString(initialStoreJson)));
    });
    settleH = apiH.getProp('settle'); runH = apiH.getProp('run'); stalledH = apiH.getProp('stalled');

    let userFn: JSValueHandle;
    try { userFn = vm.evalCode(`(async () => {\n${code}\n})`, 'codemode.js'); } catch (err) {
      if (err instanceof JSException) { const hint = `${err.name}: ${err.message}`; err.dispose(); return failOut(hint, 'Codemode script failed syntax compilation.'); }
      throw err;
    }

    vm.callFunction(runH, apiH, userFn).dispose();
    userFn.dispose();
    drainJobs();

    while (!doneResult && outboundCalls.length > 0) {
      checkDeadline();
      const batch = outboundCalls.splice(0);
      // Stop the simulation before the first effect. Only the safe prefix can be replayed.
      const stopAt = dryJournal ? batch.findIndex(call => toolsMap.get(call.name)?.spec.replaySafety === 'unsafe') : -1;
      if (stopAt >= 0) batch.length = stopAt;

      type SettledCall = { id: number; ok: boolean; json?: string; errMsg?: string };
      const settledResults = await Promise.all(batch.map(async ({ id, name, argsJson }): Promise<SettledCall> => {
        const entry = toolsMap.get(name);
        if (!entry) return { id, ok: false, errMsg: `Unknown tool ${name}` };
        const seq = ++seqCounter;
        const t0 = performance.now();
        try {
          checkDeadline();
          const parsedArgs: unknown = JSON.parse(argsJson);
          if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
            return { id, ok: false, errMsg: `TypeError: Tool ${name} arguments must be a plain object` };
          }
          const args = parsedArgs as Record<string, unknown>;
          if (name === 'memory_read') {
            memoryTainted = true;
            memoryTargets.add(args.target === 'USER.md' ? 'USER.md' : 'MEMORY.md');
          }
          const cached = priorJournal?.get(seq);
          const key = cached || dryJournal ? stableJson(args) : '';
          const replay = cached?.name === name && cached.args === key;
          let result: unknown;
          if (replay) {
            result = cached.result;
          } else {
            result = await waitForHost(entry.invoke(args, signal), signal);
          }
          dryJournal?.set(seq, { name, args: key, result });
          const json = JSON.stringify(result);
          const preview = json ?? 'null';
          const record: CodemodeJournalEntry = {
            seq, toolName: name, argsPreview: argsJson, replayedFromJournal: replay,
            replaySafety: entry.spec.replaySafety,
            durationMs: replay ? 0.4 : Number(Math.max(0.2, performance.now() - t0).toFixed(2)),
            resultPreview: preview.length > 96 ? `${preview.slice(0, 93)}...` : preview,
          };
          if (!dryJournal && result && typeof result === 'object' && 'ok' in result && result.ok) {
            if (name === 'read_file' || name === 'workspace_read_file') {
              const read = result as WorkspaceReadResult;
              if (read.readToken) tokens.set(normalizeWorkspacePath(read.path), read.readToken);
            } else if (entry.spec.replaySafety === 'unsafe' && 'diffStat' in result) {
              const write = result as WorkspaceWriteResult | WorkspaceEditResult;
              if (write.nextReadToken) tokens.set(normalizeWorkspacePath(write.path), write.nextReadToken);
              record.diffStat = { additions: write.diffStat.additions, deletions: write.diffStat.deletions };
            }
          }
          journal.push(record);
          return { id, ok: true, json };
        } catch (err) {
          return { id, ok: false, errMsg: err instanceof Error ? err.message : String(err) };
        }
      }));
      journal.sort((a, b) => a.seq - b.seq);
      checkDeadline();
      if (stopAt >= 0) return { ok: true, interrupted: false, wasmFingerprint, consoleLogs, journal, finalOutput: '', ...memoryTaintFields() };
      vm.withScope(() => {
        for (const s of settledResults) {
          vm.callFunction(
            settleH!, apiH!, vm.newNumber(s.id), s.ok ? vm.true : vm.false,
            s.ok ? (s.json === undefined ? vm.undefined : vm.newString(s.json)) : vm.newString(s.errMsg ?? 'Tool error'),
          );
        }
      });
      drainJobs();
    }

    checkDeadline();
    // Simulate a crash before the final result is persisted, keeping at least the first receipt.
    if (dryJournal && seqCounter > 1) dryJournal.delete(seqCounter);
    if (!doneResult) vm.callFunction(stalledH, apiH).dispose();
    const finalDone = doneResult as { ok: boolean; payload?: string } | null;
    if (!finalDone || !finalDone.ok || interrupted) {
      const rawErr = finalDone?.payload ?? 'Unknown QuickJS execution failure';
      if (rawErr.includes('interrupted')) interrupted = true;
      return failOut(
        interrupted ? describeInterruptError(callerSignal, timeoutMs, 'QuickJS execution interrupted') : rawErr,
      );
    }

    let formatted = '';
    if (finalDone.payload !== undefined) {
      const parsed: unknown = JSON.parse(finalDone.payload);
      formatted = typeof parsed === 'string' ? parsed : parsed !== null && typeof parsed === 'object' ? JSON.stringify(parsed, null, 2) : String(parsed);
    } else if (textOutputs.length > 0) formatted = textOutputs.join('\n');
    return { ok: true, interrupted: false, wasmFingerprint, consoleLogs, journal, finalOutput: formatted, ...memoryTaintFields() };
  } catch (err) {
    if (signal.aborted) interrupted = true;
    if (err instanceof JSException) {
      const msg = `${err.name}: ${err.message}`;
      if (msg.includes('interrupted')) interrupted = true;
      err.dispose();
      return failOut(
        interrupted ? describeInterruptError(callerSignal, timeoutMs, 'QuickJS execution interrupted') : msg,
      );
    }
    if (interrupted) {
      return failOut(formatCaughtInterruptError(err, callerSignal, timeoutMs));
    }
    return failOut(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  } finally {
    stalledH?.dispose(); runH?.dispose(); settleH?.dispose(); apiH?.dispose(); bridgeH?.dispose();
    vm.dispose();
  }
}

export async function executeQuickJsWasiCodemode(
  code: string,
  options?: QuickJsCodemodeOptions,
): Promise<CodemodeExecutionResult> {
  const tCompile0 = performance.now();
  const tmpl = await getQuickJsSnapshotTemplate();
  const warmStartMs = Number(Math.max(0.1, performance.now() - tCompile0).toFixed(2));
  const maxToolCalls = Math.max(0, Math.min(64, Math.floor(options?.maxToolCalls ?? 24)));
  const timeoutMs = Math.max(20, Math.min(15_000, Math.floor(options?.timeoutMs ?? DEFAULT_TIMEOUT_MS)));
  const initialStoreJson = options?.initialStore ? JSON.stringify(options.initialStore) : '{}';
  const tokens = options?.readTokensByPath ?? new Map<string, string>();
  const { toolsMap, toolNamesJson, checkpoints } = buildHostTools({ ...options, readTokensByPath: tokens });
  const startedAt = performance.now();
  const timeout = AbortSignal.timeout(timeoutMs);
  const callerSignal = options?.signal;
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  const params = {
    tmpl, code, toolsMap, toolNamesJson, maxToolCalls, timeoutMs, initialStoreJson,
    signal, callerSignal, deadlineMs: startedAt + timeoutMs, tokens,
  };
  let pass: WasmPassOutcome;
  if (options?.simulateCrashReplay) {
    const dryJournal = new Map<number, ReplayEntry>();
    const dry = await runSingleWasmPass({ ...params, dryJournal });
    pass = !dry.ok || dry.interrupted || signal.aborted
      ? dry
      : await runSingleWasmPass({ ...params, priorJournal: dryJournal });
  } else {
    pass = await runSingleWasmPass(params);
  }
  const elapsedMs = performance.now() - startedAt;
  const journalMs = pass.journal.reduce((s, j) => s + j.durationMs, 0);
  const totalDurationMs = Number((warmStartMs + Math.max(elapsedMs, journalMs)).toFixed(2));

  return {
    ok: pass.ok, engine: 'quickjs-wasi', wasmHeapLimitBytes: WASM_HEAP_LIMIT_BYTES,
    wasmFingerprint: pass.wasmFingerprint, interrupted: pass.interrupted,
    executedCode: code, consoleLogs: pass.consoleLogs, warmStartMs, totalDurationMs,
    journal: pass.journal, finalOutput: pass.finalOutput, errorHint: pass.errorHint,
    ...(pass.memoryTainted ? { memoryTainted: true } : {}),
    ...(pass.memoryTargets?.length ? { memoryTargets: pass.memoryTargets } : {}),
    ...(checkpoints.length > 0 ? { checkpoints } : {}),
    telemetry: buildCodemodeTelemetry(code, pass.finalOutput, pass.journal.length, totalDurationMs),
  };
}
