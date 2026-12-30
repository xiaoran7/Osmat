/**
 * Managed Persistent MCP Connection Pool & HTTP Session Cache (`mcp-pool.ts`):
 * Keeps initialized stdio MCP child processes and Streamable HTTP `mcp-session-id`
 * entries warm with bounded LRU capacity, unreferenced idle TTL timers, crash/timeout
 * eviction, bounded HTTP DELETE teardown on eviction/disposal, and `fetchImpl` isolation.
 *
 * Author: Tanner
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import {
  attachStdioJsonRpcReader,
  buildMcpServerSignature,
  extractMcpTextContent,
  formatMcpRpcError,
  isMcpJsonRpcResponse,
  isPlainRecord,
  normalizeMcpCallResponse,
  parseSseJsonRpcMessages,
  validateMcpInitializeResponse,
  type McpInvokeResult,
  type McpPoolServerConfig,
} from './mcp-pool-protocol.js';
import { killProcessTreeSafe } from './process-tree.js';

export {
  attachStdioJsonRpcReader,
  buildMcpServerSignature,
  extractMcpTextContent,
  formatMcpRpcError,
  isMcpJsonRpcResponse,
  isPlainRecord,
  normalizeMcpCallResponse,
  parseSseJsonRpcMessages,
  validateMcpInitializeResponse,
  type McpInvokeResult,
  type McpPoolServerConfig,
};

const MCP_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_INIT_TIMEOUT_MS = 25_000;
const DEFAULT_ABORT_GRACE_MS = 1_500;
const DEFAULT_POOL_IDLE_TTL_MS = 120_000;
const DEFAULT_MAX_STDIO_POOL_ENTRIES = 16;
const DEFAULT_MAX_HTTP_SESSION_ENTRIES = 64;

let poolIdleTtlMs = DEFAULT_POOL_IDLE_TTL_MS;
let maxStdioPoolEntries = DEFAULT_MAX_STDIO_POOL_ENTRIES;
let maxHttpSessionEntries = DEFAULT_MAX_HTTP_SESSION_ENTRIES;

interface PendingRpc {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

interface RefableStream {
  ref?: () => void;
  unref?: () => void;
}

function setChildRefState(child: ChildProcess, active: boolean): void {
  const fn = active ? 'ref' : 'unref';
  try { child[fn]?.(); } catch { /* ignore */ }
  for (const s of [child.stdin, child.stdout, child.stderr] as (RefableStream | null | undefined)[]) {
    try { s?.[fn]?.(); } catch { /* ignore */ }
  }
}

export function terminateMcpChildTree(child: ChildProcess): Promise<void> {
  try { child.stdin?.end(); } catch { /* ignore */ }
  return killProcessTreeSafe(child.pid ?? null, child).catch(() => undefined);
}

export class PooledStdioConnection {
  readonly key: string;
  readonly serverName: string;
  readonly child: ChildProcess;
  private stderrTail = '';
  private readonly stderrDecoder = new StringDecoder('utf8');
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private abortGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private hasUnverifiedAbort = false;
  private inFlight = 0;
  private closed = false;
  private initialized = false;
  private initPromise: Promise<void>;
  private disposePromise: Promise<void> | null = null;
  private readonly onEvict: (conn: PooledStdioConnection) => void;

  constructor(key: string, cfg: McpPoolServerConfig, onEvict: (conn: PooledStdioConnection) => void) {
    this.key = key;
    this.serverName = cfg.name;
    this.onEvict = onEvict;
    this.child = spawn(cfg.command!, cfg.args ?? [], {
      cwd: cfg.cwd,
      env: cfg.env ? { ...process.env, ...cfg.env } : process.env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    attachStdioJsonRpcReader(this.child.stdout, (msg) => {
      if (isPlainRecord(msg.error) || Object.prototype.hasOwnProperty.call(msg, 'result')) {
        this.hasUnverifiedAbort = false;
        this.clearAbortGraceTimer();
      }
      const handler = this.pending.get(msg.id);
      if (handler) {
        this.pending.delete(msg.id);
        handler.resolve(msg);
      }
    });

    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : this.stderrDecoder.write(chunk);
      if (text) this.stderrTail = `${this.stderrTail}${text}`.slice(-2000);
    });
    this.child.stderr?.on('end', () => {
      const tail = this.stderrDecoder.end();
      if (tail) this.stderrTail = `${this.stderrTail}${tail}`.slice(-2000);
    });
    this.child.stdin?.on('error', (err) => {
      this.failAndEvict(`MCP stdio stdin error for "${this.serverName}": ${err.message}`);
    });
    this.child.stdout?.on('error', (err) => {
      this.failAndEvict(`MCP stdio stdout error for "${this.serverName}": ${err.message}`);
    });
    this.child.once('error', (err) => {
      this.failAndEvict(`Failed to spawn MCP server "${this.serverName}": ${err.message}`);
    });
    this.child.once('close', (code) => {
      const detail = this.stderrTail ? `: ${this.stderrTail.trim().slice(0, 300)}` : '';
      this.failAndEvict(`MCP stdio server "${this.serverName}" exited early (code=${code ?? -1})${detail}`);
    });

    this.initPromise = this.runInitialize(cfg.timeoutMs ?? DEFAULT_INIT_TIMEOUT_MS);
    // Prevent unhandled rejection when all callers aborted before init failed.
    this.initPromise.catch(() => undefined);
  }

  isAlive(): boolean {
    if (
      this.closed ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null ||
      this.child.killed ||
      !(this.child.stdin && !this.child.stdin.destroyed && this.child.stdin.writable)
    ) {
      return false;
    }
    if (typeof this.child.pid === 'number') {
      try {
        process.kill(this.child.pid, 0);
      } catch {
        return false;
      }
    }
    return true;
  }

  isIdle(): boolean {
    return this.inFlight === 0 && this.initialized;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private clearAbortGraceTimer(): void {
    if (this.abortGraceTimer !== null) {
      clearTimeout(this.abortGraceTimer);
      this.abortGraceTimer = null;
    }
  }

  private armAbortGraceTimer(timeoutMs: number): void {
    this.clearAbortGraceTimer();
    if (this.closed) return;
    const graceMs = Math.max(1, Math.min(timeoutMs, DEFAULT_ABORT_GRACE_MS));
    this.abortGraceTimer = setTimeout(() => {
      this.abortGraceTimer = null;
      if (!this.closed && this.hasUnverifiedAbort && this.inFlight === 0) {
        this.failAndEvict(
          `MCP stdio server "${this.serverName}" did not respond within ${graceMs}ms after request cancellation.`,
        );
      }
    }, graceMs);
    this.abortGraceTimer.unref?.();
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.closed || this.inFlight > 0 || !this.initialized) return;
    setChildRefState(this.child, false);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.inFlight === 0) this.dispose();
    }, poolIdleTtlMs);
    this.idleTimer.unref?.();
  }

  private sendFrame(obj: Record<string, unknown>): boolean {
    if (!this.isAlive()) return false;
    try {
      this.child.stdin!.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch (err) {
      this.failAndEvict(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  private sendRpcRaw(rpcMethod: string, rpcParams: Record<string, unknown>): { id: number; promise: Promise<Record<string, unknown>> } {
    const id = this.nextId++;
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      if (!this.isAlive()) {
        reject(new Error(`MCP stdio server "${this.serverName}" is not running.`));
        return;
      }
      this.pending.set(id, { resolve, reject });
      if (!this.sendFrame({ jsonrpc: '2.0', id, method: rpcMethod, params: rpcParams })) {
        this.pending.delete(id);
        reject(new Error(`Failed to write to MCP stdio server "${this.serverName}".`));
      }
    });
    return { id, promise };
  }

  private async runInitialize(initTimeoutMs: number): Promise<void> {
    const initTimer = setTimeout(() => {
      this.failAndEvict(`MCP stdio server "${this.serverName}" initialize timed out after ${initTimeoutMs}ms.`);
    }, initTimeoutMs);
    initTimer.unref?.();
    try {
      const { promise } = this.sendRpcRaw('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'osmat', version: '2.6.8' },
      });
      const initRes = await promise;
      const initError = validateMcpInitializeResponse(initRes);
      if (initError) {
        this.failAndEvict(initError);
        throw new Error(initError);
      }
      if (!this.sendFrame({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })) {
        const msg = `Failed to send initialized notification to "${this.serverName}".`;
        this.failAndEvict(msg);
        throw new Error(msg);
      }
      this.initialized = true;
      if (!this.closed && this.inFlight === 0) this.armIdleTimer();
    } finally {
      clearTimeout(initTimer);
    }
  }

  async call(
    method: 'tools/list' | 'tools/call',
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<McpInvokeResult> {
    if (signal?.aborted) return { ok: false, error: 'MCP stdio request aborted.' };
    this.clearIdleTimer();
    this.inFlight += 1;
    setChildRefState(this.child, true);

    let callTimer: ReturnType<typeof setTimeout> | null = null;
    let activeRpcId: number | null = null;
    let settled = false;

    return new Promise<McpInvokeResult>((resolveDone) => {
      const finish = (res: McpInvokeResult) => {
        if (settled) return;
        settled = true;
        if (callTimer !== null) { clearTimeout(callTimer); callTimer = null; }
        signal?.removeEventListener('abort', onAbort);
        this.inFlight = Math.max(0, this.inFlight - 1);
        if (!this.closed && this.inFlight === 0 && this.hasUnverifiedAbort && this.abortGraceTimer === null) {
          this.armAbortGraceTimer(timeoutMs);
        }
        if (!this.closed && this.inFlight === 0 && this.initialized) this.armIdleTimer();
        resolveDone(res);
      };

      const onAbort = () => {
        if (activeRpcId !== null) {
          const cancelledId = activeRpcId;
          activeRpcId = null;
          this.pending.delete(cancelledId);
          const sent = this.sendFrame({
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId: cancelledId, reason: 'MCP stdio request aborted.' },
          });
          if (!sent) {
            this.failAndEvict(`Failed to send cancellation to MCP stdio server "${this.serverName}".`);
          } else {
            this.hasUnverifiedAbort = true;
            this.armAbortGraceTimer(timeoutMs);
          }
        }
        finish({ ok: false, error: 'MCP stdio request aborted.' });
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      callTimer = setTimeout(() => {
        const errMsg = `MCP stdio server "${this.serverName}" timed out after ${timeoutMs}ms.`;
        this.failAndEvict(errMsg);
        finish({ ok: false, error: errMsg });
      }, timeoutMs);
      callTimer.unref?.();

      void (async () => {
        try {
          await this.initPromise;
          if (settled) return;
          const rpc = this.sendRpcRaw(method, params);
          activeRpcId = rpc.id;
          const callRes = await rpc.promise;
          activeRpcId = null;
          if (settled) return;
          finish(normalizeMcpCallResponse(callRes));
        } catch (err) {
          finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      })();
    });
  }

  failAndEvict(reason: string): Promise<void> {
    if (this.closed) return this.disposePromise ?? Promise.resolve();
    this.closed = true;
    this.hasUnverifiedAbort = false;
    this.clearIdleTimer();
    this.clearAbortGraceTimer();
    this.onEvict(this);
    const err = new Error(reason);
    const waiters = [...this.pending.values()];
    this.pending.clear();
    for (const w of waiters) w.reject(err);
    this.disposePromise = trackStdioDisposal(this.key, terminateMcpChildTree(this.child));
    return this.disposePromise;
  }

  dispose(): Promise<void> {
    return this.failAndEvict(`MCP stdio server "${this.serverName}" closed.`);
  }
}

interface ScopeSignatureRecord {
  ownerId?: string;
  homeDir: string;
  baseFile: string;
  projectFile: string;
  projectFileHash?: string;
  baseSigs: Set<string>;
  projectSigs: Set<string>;
}

export interface McpPoolScopeProvenance {
  ownerId?: string;
  homeDir?: string;
  baseFile?: string;
  projectFile?: string;
  projectFileHash?: string;
  baseFileSignatures?: Iterable<string>;
  baseSignatures?: Iterable<string>;
  projectSignatures?: Iterable<string>;
}

const stdioPool = new Map<string, PooledStdioConnection>();
const pendingStdioDisposals = new Map<Promise<void>, string>();
const scopeSignatures = new Map<string, ScopeSignatureRecord>();
let exitHookRegistered = false;

function trackStdioDisposal(sig: string, disposal: Promise<void>): Promise<void> {
  const tracked = disposal.finally(() => {
    pendingStdioDisposals.delete(tracked);
  });
  pendingStdioDisposals.set(tracked, sig);
  return disposal;
}

function ensureProcessExitCleanup(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    if (process.platform === 'win32') {
      for (const conn of [...stdioPool.values()]) {
        try { conn.child.stdin?.end(); } catch { /* ignore */ }
        try { conn.child.kill(); } catch { /* ignore */ }
      }
    }
    disposeLocalMcpPool();
  });
}

function evictStdioIfFull(): void {
  while (stdioPool.size >= maxStdioPoolEntries) {
    let victim: PooledStdioConnection | undefined;
    for (const conn of stdioPool.values()) {
      if (conn.isIdle()) { victim = conn; break; }
    }
    victim ??= stdioPool.values().next().value;
    if (!victim) break;
    victim.dispose();
  }
}

export function acquireStdioConnection(cfg: McpPoolServerConfig): PooledStdioConnection {
  ensureProcessExitCleanup();
  const key = buildMcpServerSignature(cfg);
  const existing = stdioPool.get(key);
  if (existing) {
    if (existing.isAlive()) {
      stdioPool.delete(key);
      stdioPool.set(key, existing);
      return existing;
    }
    existing.dispose();
  }
  evictStdioIfFull();
  const conn = new PooledStdioConnection(key, cfg, (dead) => {
    if (stdioPool.get(dead.key) === dead) stdioPool.delete(dead.key);
  });
  stdioPool.set(key, conn);
  return conn;
}

export interface CachedHttpSession {
  sessionId?: string;
  nextId: number;
  timer: ReturnType<typeof setTimeout> | null;
  teardown?: (sessionId: string) => void;
}

export interface HttpSessionPool {
  epoch: number;
  sessions: Map<string, CachedHttpSession>;
  inFlightInit: Map<string, Promise<{ ok: boolean; session?: CachedHttpSession; error?: string }>>;
  signatureVersions: Map<string, number>;
}

function createHttpSessionPool(): HttpSessionPool {
  return { epoch: 0, sessions: new Map(), inFlightInit: new Map(), signatureVersions: new Map() };
}

export function getHttpSignatureVersion(pool: HttpSessionPool, key: string): number {
  return pool.signatureVersions.get(key) ?? 0;
}

const defaultHttpSessionPool = createHttpSessionPool();
let customHttpSessionPools = new WeakMap<typeof fetch, HttpSessionPool>();
const activeCustomPoolRefs = new Set<WeakRef<HttpSessionPool>>();

export function getHttpSessionPool(fetchImpl?: typeof fetch): HttpSessionPool {
  if (!fetchImpl) return defaultHttpSessionPool;
  let pool = customHttpSessionPools.get(fetchImpl);
  if (!pool) {
    pool = createHttpSessionPool();
    customHttpSessionPools.set(fetchImpl, pool);
    activeCustomPoolRefs.add(new WeakRef(pool));
  }
  return pool;
}

export function deleteHttpSessionEntry(
  cache: Map<string, CachedHttpSession>,
  key: string,
  sendDelete = true,
): void {
  const entry = cache.get(key);
  if (!entry) return;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  cache.delete(key);
  if (sendDelete && entry.sessionId && entry.teardown) {
    try { entry.teardown(entry.sessionId); } catch { /* best-effort teardown */ }
  }
}

export function armHttpSessionIdleTimer(
  cache: Map<string, CachedHttpSession>,
  key: string,
  entry: CachedHttpSession,
): void {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (cache.get(key) === entry) deleteHttpSessionEntry(cache, key, true);
  }, poolIdleTtlMs);
  entry.timer.unref?.();
}

export function setHttpSessionEntry(
  cache: Map<string, CachedHttpSession>,
  key: string,
  sessionId?: string,
  teardown?: (sessionId: string) => void,
): CachedHttpSession {
  deleteHttpSessionEntry(cache, key, true);
  while (cache.size >= maxHttpSessionEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    deleteHttpSessionEntry(cache, oldestKey, true);
  }
  const entry: CachedHttpSession = { sessionId, nextId: 2, timer: null, teardown };
  cache.set(key, entry);
  armHttpSessionIdleTimer(cache, key, entry);
  return entry;
}

function clearHttpPool(pool: HttpSessionPool): void {
  pool.epoch += 1;
  for (const key of [...pool.sessions.keys()]) {
    deleteHttpSessionEntry(pool.sessions, key, true);
  }
  pool.inFlightInit.clear();
  pool.signatureVersions.clear();
}

function evictHttpSignature(pool: HttpSessionPool, sig: string): void {
  pool.signatureVersions.set(sig, (pool.signatureVersions.get(sig) ?? 0) + 1);
  pool.inFlightInit.delete(sig);
  deleteHttpSessionEntry(pool.sessions, sig, true);
}

function isSignatureReferenced(sig: string): boolean {
  for (const record of scopeSignatures.values()) {
    if (record.baseSigs.has(sig) || record.projectSigs.has(sig)) return true;
  }
  return false;
}

function isSignatureReferencedByOwner(ownerId: string, sig: string): boolean {
  for (const record of scopeSignatures.values()) {
    if (record.ownerId === ownerId && (record.baseSigs.has(sig) || record.projectSigs.has(sig))) {
      return true;
    }
  }
  return false;
}

function evictSignatureFromPools(sig: string): Promise<void>[] {
  const disposals: Promise<void>[] = [];
  for (const [pending, pendingSig] of pendingStdioDisposals.entries()) {
    if (pendingSig === sig) disposals.push(pending);
  }
  const conn = stdioPool.get(sig);
  if (conn) disposals.push(conn.dispose());

  evictHttpSignature(defaultHttpSessionPool, sig);

  for (const ref of [...activeCustomPoolRefs]) {
    const pool = ref.deref();
    if (!pool) {
      activeCustomPoolRefs.delete(ref);
      continue;
    }
    evictHttpSignature(pool, sig);
  }
  return disposals;
}

export function evictMcpServerFromPool(cfg: McpPoolServerConfig): void {
  evictSignatureFromPools(buildMcpServerSignature(cfg));
}

export function registerMcpPoolOwnerSignatures(ownerId: string, signatures: Iterable<string>): void {
  const normalizedOwner = ownerId.trim();
  if (!normalizedOwner) return;
  const ownerScopeKey = `owner:${normalizedOwner}`;
  let record = scopeSignatures.get(ownerScopeKey);
  for (const sig of signatures) {
    if (!sig || isSignatureReferencedByOwner(normalizedOwner, sig)) continue;
    if (!record) {
      record = {
        ownerId: normalizedOwner,
        homeDir: '',
        baseFile: '',
        projectFile: '',
        baseSigs: new Set<string>(),
        projectSigs: new Set<string>(),
      };
      scopeSignatures.set(ownerScopeKey, record);
    }
    record.projectSigs.add(sig);
  }
}

export function releaseMcpPoolOwnerSignature(ownerId: string, signature: string): void {
  const normalizedOwner = ownerId.trim();
  if (!normalizedOwner || !signature) return;
  let removed = false;
  for (const [scopeKey, record] of [...scopeSignatures.entries()]) {
    if (record.ownerId !== normalizedOwner) continue;
    const removedBase = record.baseSigs.delete(signature);
    const removedProject = record.projectSigs.delete(signature);
    if (removedBase || removedProject) {
      removed = true;
      if (record.baseSigs.size === 0 && record.projectSigs.size === 0) {
        scopeSignatures.delete(scopeKey);
      }
    }
  }
  if (removed && !isSignatureReferenced(signature)) {
    evictSignatureFromPools(signature);
  }
}

export function releaseMcpPoolOwner(ownerId: string): Promise<void> {
  const normalizedOwner = ownerId.trim();
  if (!normalizedOwner) return Promise.resolve();
  const candidates = new Set<string>();
  for (const [scopeKey, record] of [...scopeSignatures.entries()]) {
    if (record.ownerId !== normalizedOwner) continue;
    for (const sig of record.baseSigs) candidates.add(sig);
    for (const sig of record.projectSigs) candidates.add(sig);
    scopeSignatures.delete(scopeKey);
  }
  const disposals = new Set<Promise<void>>();
  for (const sig of candidates) {
    if (!isSignatureReferenced(sig)) {
      for (const disposal of evictSignatureFromPools(sig)) {
        disposals.add(disposal);
      }
    }
  }
  return disposals.size > 0 ? Promise.allSettled([...disposals]).then(() => undefined) : Promise.resolve();
}

export function reconcileMcpPoolScope(
  scopeKey: string,
  activeSignatures: Iterable<string>,
  provenance?: McpPoolScopeProvenance,
): void {
  const prev = scopeSignatures.get(scopeKey);
  const hasSplitProvenance =
    provenance?.baseSignatures !== undefined || provenance?.projectSignatures !== undefined;
  const normalizedOwner = provenance?.ownerId?.trim() || undefined;
  const resolvedHomeDir = provenance?.homeDir ?? '';
  const resolvedBaseFile = provenance?.baseFile ?? '';
  const resolvedProjectFile = provenance?.projectFile ?? '';
  const resolvedProjectFileHash = provenance?.projectFileHash;
  const nextBaseSigs = hasSplitProvenance ? new Set(provenance?.baseSignatures ?? []) : new Set<string>();
  const nextProjectSigs = hasSplitProvenance
    ? new Set(provenance?.projectSignatures ?? [])
    : new Set(activeSignatures);

  const candidates = new Set<string>();
  if (prev) {
    for (const sig of prev.baseSigs) {
      if (!nextBaseSigs.has(sig) && !nextProjectSigs.has(sig)) candidates.add(sig);
    }
    for (const sig of prev.projectSigs) {
      if (!nextBaseSigs.has(sig) && !nextProjectSigs.has(sig)) candidates.add(sig);
    }
  }

  if (nextBaseSigs.size > 0 || nextProjectSigs.size > 0) {
    scopeSignatures.set(scopeKey, {
      ...(normalizedOwner ? { ownerId: normalizedOwner } : {}),
      homeDir: resolvedHomeDir,
      baseFile: resolvedBaseFile,
      projectFile: resolvedProjectFile,
      ...(resolvedProjectFileHash !== undefined ? { projectFileHash: resolvedProjectFileHash } : {}),
      baseSigs: nextBaseSigs,
      projectSigs: nextProjectSigs,
    });
  } else {
    scopeSignatures.delete(scopeKey);
  }

  if (resolvedBaseFile && provenance?.baseFileSignatures !== undefined) {
    const latestBaseFileSigs = new Set(provenance.baseFileSignatures);
    for (const [otherKey, record] of [...scopeSignatures.entries()]) {
      if (otherKey === scopeKey || record.baseFile !== resolvedBaseFile) continue;
      for (const sig of [...record.baseSigs]) {
        if (!latestBaseFileSigs.has(sig)) {
          record.baseSigs.delete(sig);
          candidates.add(sig);
        }
      }
      if (record.baseSigs.size === 0 && record.projectSigs.size === 0) {
        scopeSignatures.delete(otherKey);
      }
    }
  }

  if (resolvedHomeDir && resolvedProjectFile && provenance?.projectSignatures !== undefined) {
    const hasProjectFileHash = resolvedProjectFileHash !== undefined;
    for (const [otherKey, record] of [...scopeSignatures.entries()]) {
      if (otherKey === scopeKey || record.projectFile !== resolvedProjectFile) {
        continue;
      }
      const sameHome = record.homeDir === resolvedHomeDir;
      const staleCrossHomeHash =
        !sameHome && hasProjectFileHash && record.projectFileHash !== resolvedProjectFileHash;
      if (!sameHome && !staleCrossHomeHash) {
        continue;
      }
      for (const sig of [...record.projectSigs]) {
        if (staleCrossHomeHash || !nextProjectSigs.has(sig)) {
          record.projectSigs.delete(sig);
          candidates.add(sig);
        }
      }
      if (sameHome && hasProjectFileHash) {
        record.projectFileHash = resolvedProjectFileHash;
      }
      if (record.baseSigs.size === 0 && record.projectSigs.size === 0) {
        scopeSignatures.delete(otherKey);
      }
    }
  }

  for (const sig of candidates) {
    if (!isSignatureReferenced(sig)) {
      evictSignatureFromPools(sig);
    }
  }
}

export function disposeLocalMcpPool(): Promise<void> {
  scopeSignatures.clear();
  const disposals = new Set<Promise<void>>(pendingStdioDisposals.keys());
  for (const conn of [...stdioPool.values()]) disposals.add(conn.dispose());
  stdioPool.clear();
  clearHttpPool(defaultHttpSessionPool);
  for (const ref of [...activeCustomPoolRefs]) {
    const pool = ref.deref();
    if (pool) clearHttpPool(pool);
  }
  activeCustomPoolRefs.clear();
  customHttpSessionPools = new WeakMap<typeof fetch, HttpSessionPool>();
  return Promise.allSettled([...disposals]).then(() => undefined);
}

export function configureLocalMcpPool(options?: {
  idleTtlMs?: number;
  maxStdioEntries?: number;
  maxHttpEntries?: number;
}): void {
  poolIdleTtlMs = options?.idleTtlMs && options.idleTtlMs > 0 ? options.idleTtlMs : DEFAULT_POOL_IDLE_TTL_MS;
  maxStdioPoolEntries = options?.maxStdioEntries && options.maxStdioEntries > 0 ? options.maxStdioEntries : DEFAULT_MAX_STDIO_POOL_ENTRIES;
  maxHttpSessionEntries = options?.maxHttpEntries && options.maxHttpEntries > 0 ? options.maxHttpEntries : DEFAULT_MAX_HTTP_SESSION_ENTRIES;
}

export function getLocalMcpPoolStats(fetchImpl?: typeof fetch): { stdioCount: number; httpCount: number } {
  const httpPool = fetchImpl ? customHttpSessionPools.get(fetchImpl) : defaultHttpSessionPool;
  return { stdioCount: stdioPool.size, httpCount: httpPool?.sessions.size ?? 0 };
}
