/**
 * Bounded TTL in-flight & completed receipt deduplicator for Dovet sends (`dovet-send-dedup.ts`).
 * - Keys entries by `(serverUrl, room, operation, clientMessageId)` so cross-relay/cross-room sends stay isolated.
 * - Coalesces concurrent retries with ref-counted shared AbortSignal (only aborts upstream when the last waiter leaves).
 * - Serves cached receipts within TTL and reconciles uncertain upstream failures via `listMessages`.
 * - Scoped per `DovetPluginStore` via WeakMap so HTTP routes and native agent tools share one deduplicator cleanly.
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import type { DovetDeliverResult, DovetMessageItem } from '@osmat/protocol';
import { DovetRelayClient, DovetRelayError } from '@osmat/plugins';
import type { DovetPluginStore } from './dovet-plugin-store.js';

export type DovetSendOperation = 'text' | 'upload' | 'deliver-workspace-file';

export interface DovetDedupKey {
  serverUrl: string;
  room: string;
  operation: DovetSendOperation;
  clientMessageId: string;
}

export interface DovetDedupRunOptions {
  signal?: AbortSignal;
}

interface CompletedEntry<T> {
  value: T;
  expiresAt: number;
}

interface InFlightEntry<T> {
  promise: Promise<T>;
  abortController: AbortController;
  activeWaiters: number;
}

const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_ENTRIES = 512;
export const DOVET_CLIENT_MSG_ID_MAX_LEN = 128;

export function normalizeClientMessageId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim();
  if (!cleaned || cleaned.length > DOVET_CLIENT_MSG_ID_MAX_LEN) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(cleaned)) return undefined;
  return cleaned;
}

/**
 * Derives a deterministic part key (`:text` / `:file`) that always fits within `DOVET_CLIENT_MSG_ID_MAX_LEN` (128).
 * Short IDs append the suffix verbatim; long IDs use a 16-hex SHA-256 digest before the suffix so truncation never
 * drops the discriminator or causes reconcile mismatches.
 */
export function derivePartClientMessageId(baseId: string, suffix: ':text' | ':file'): string {
  if (baseId.length + suffix.length <= DOVET_CLIENT_MSG_ID_MAX_LEN) {
    return `${baseId}${suffix}`;
  }
  const digest = createHash('sha256').update(baseId).digest('hex').slice(0, 16);
  const prefixBudget = Math.max(1, DOVET_CLIENT_MSG_ID_MAX_LEN - suffix.length - 1 - digest.length);
  return `${baseId.slice(0, prefixBudget)}~${digest}${suffix}`;
}

function isUncertainFailure(err: unknown): boolean {
  if (err instanceof DovetRelayError) {
    return err.status >= 500 || err.status === 408 || err.status === 0;
  }
  const status = (err as { statusCode?: unknown; status?: unknown } | null)?.statusCode
    ?? (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number') {
    return status >= 500 || status === 408;
  }
  return true;
}

function buildDeliverResultFromMessage(
  msg: DovetMessageItem,
  serverUrl: string,
  fallbackSender: string,
  fallbackSenderName: string,
): DovetDeliverResult {
  const base = serverUrl.replace(/\/+$/, '');
  const sender = msg.sender || fallbackSender;
  const senderName = msg.senderName || fallbackSenderName;
  if (msg.type === 'file') {
    const fileName = msg.name || `file-${msg.id}.bin`;
    const cache = msg.cache;
    return {
      ok: true,
      room: msg.room,
      sender,
      senderName,
      fileMessageId: msg.id,
      fileName,
      ...(typeof msg.size === 'number' ? { fileSize: msg.size } : {}),
      ...(cache ? { cache, fileUrl: `${base}/file/${encodeURIComponent(cache)}/${encodeURIComponent(fileName)}` } : {}),
    };
  }
  return {
    ok: true,
    room: msg.room,
    sender,
    senderName,
    textMessageId: msg.id,
  };
}

export async function reconcileDovetMessageByClientId(params: {
  client: DovetRelayClient;
  room: string;
  expectedType: 'text' | 'file';
  clientMessageId: string;
  fallbackSender: string;
  fallbackSenderName: string;
}): Promise<DovetDeliverResult | null> {
  try {
    const page = await params.client.listMessages({ room: params.room, limit: 30 });
    const match = page.items.find(
      (item) => item.type === params.expectedType && item.meta?.clientMessageId === params.clientMessageId,
    );
    if (!match) return null;
    return buildDeliverResultFromMessage(match, params.client.serverUrl, params.fallbackSender, params.fallbackSenderName);
  } catch (err) {
    if (err instanceof DovetRelayError) {
      const status = err.status >= 400 && err.status <= 599 ? err.status : 503;
      throw new DovetRelayError(
        'DOVET_RECONCILE_FAILED',
        `无法确认 Dovet 投递状态（对账失败），请稍后重试：${err.message}`,
        status,
        err.detail ?? err.message,
        err.causeCode ?? err.code,
      );
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new DovetRelayError(
      'DOVET_RECONCILE_FAILED',
      `无法确认 Dovet 投递状态（对账失败），请稍后重试：${detail}`,
      503,
      detail,
    );
  }
}

export class DovetSendDeduplicator {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly completed = new Map<string, CompletedEntry<unknown>>();
  private readonly inFlight = new Map<string, InFlightEntry<unknown>>();
  private readonly uncertain = new Map<string, number>();

  constructor(opts?: { ttlMs?: number; maxEntries?: number; now?: () => number }) {
    this.ttlMs = Math.max(1_000, opts?.ttlMs ?? DEFAULT_TTL_MS);
    this.maxEntries = Math.max(16, opts?.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.now = opts?.now ?? Date.now;
  }

  private compositeKey(key: DovetDedupKey): string {
    return JSON.stringify([key.serverUrl, key.room, key.operation, key.clientMessageId]);
  }

  private prune(nowMs: number): void {
    for (const [k, entry] of this.completed) {
      if (entry.expiresAt <= nowMs) this.completed.delete(k);
    }
    while (this.completed.size > this.maxEntries) {
      const oldest = this.completed.keys().next().value;
      if (oldest === undefined) break;
      this.completed.delete(oldest);
    }
    for (const [k, expiresAt] of this.uncertain) {
      if (expiresAt <= nowMs) this.uncertain.delete(k);
    }
    while (this.uncertain.size > this.maxEntries) {
      const oldest = this.uncertain.keys().next().value;
      if (oldest === undefined) break;
      this.uncertain.delete(oldest);
    }
  }

  public async run<T>(
    key: DovetDedupKey,
    execute: (signal: AbortSignal) => Promise<T>,
    reconcile?: () => Promise<T | null>,
    options?: DovetDedupRunOptions,
  ): Promise<T> {
    const callerSignal = options?.signal;
    const nowMs = this.now();
    this.prune(nowMs);
    const k = this.compositeKey(key);

    const cached = this.completed.get(k);
    if (cached && cached.expiresAt > nowMs) {
      return cached.value as T;
    }

    if (callerSignal?.aborted) {
      throw callerSignal.reason instanceof Error
        ? callerSignal.reason
        : new DOMException('Request aborted', 'AbortError');
    }

    let entry = this.inFlight.get(k) as InFlightEntry<T> | undefined;
    if (entry?.abortController.signal.aborted) {
      entry = undefined;
    }

    if (!entry) {
      const abortController = new AbortController();
      const shouldReconcile = Boolean(reconcile && (this.uncertain.get(k) ?? 0) > nowMs);
      const created: InFlightEntry<T> = {
        promise: null as unknown as Promise<T>,
        abortController,
        activeWaiters: 0,
      };
      let settled = false;
      const task = (async (): Promise<T> => {
        let inReconcile = false;
        try {
          if (shouldReconcile && reconcile) {
            inReconcile = true;
            const reconciled = await reconcile();
            inReconcile = false;
            if (reconciled !== null) {
              this.uncertain.delete(k);
              this.completed.set(k, { value: reconciled, expiresAt: this.now() + this.ttlMs });
              this.prune(this.now());
              return reconciled;
            }
          }
          if (abortController.signal.aborted) {
            throw abortController.signal.reason instanceof Error
              ? abortController.signal.reason
              : new DOMException('Request aborted', 'AbortError');
          }
          const result = await execute(abortController.signal);
          this.uncertain.delete(k);
          this.completed.set(k, { value: result, expiresAt: this.now() + this.ttlMs });
          this.prune(this.now());
          return result;
        } catch (err) {
          if (inReconcile || isUncertainFailure(err)) {
            this.uncertain.set(k, this.now() + this.ttlMs);
            this.prune(this.now());
          }
          throw err;
        } finally {
          settled = true;
          if (this.inFlight.get(k) === created) {
            this.inFlight.delete(k);
          }
        }
      })();
      // Prevent unhandledRejection if all callers detach before upstream settles.
      task.catch(() => undefined);
      created.promise = task;
      if (!settled) {
        this.inFlight.set(k, created);
      }
      entry = created;
    }

    const shared = entry;
    shared.activeWaiters += 1;

    if (!callerSignal) {
      try {
        return await shared.promise;
      } finally {
        shared.activeWaiters = Math.max(0, shared.activeWaiters - 1);
      }
    }

    let detached = false;
    const detach = (triggerAbort: boolean): void => {
      if (detached) return;
      detached = true;
      shared.activeWaiters = Math.max(0, shared.activeWaiters - 1);
      if (triggerAbort && shared.activeWaiters === 0 && !shared.abortController.signal.aborted) {
        if (this.inFlight.get(k) === shared) {
          this.inFlight.delete(k);
          this.uncertain.set(k, this.now() + this.ttlMs);
        }
        shared.abortController.abort(callerSignal.reason ?? new Error('client_disconnected'));
      }
    };

    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        detach(true);
        reject(
          callerSignal.reason instanceof Error
            ? callerSignal.reason
            : new DOMException('Request aborted', 'AbortError'),
        );
      };

      if (callerSignal.aborted) {
        onAbort();
        return;
      }

      callerSignal.addEventListener('abort', onAbort, { once: true });
      shared.promise.then(
        (value) => {
          callerSignal.removeEventListener('abort', onAbort);
          detach(false);
          resolve(value);
        },
        (err) => {
          callerSignal.removeEventListener('abort', onAbort);
          detach(false);
          reject(err);
        },
      );
    });
  }
}

const dedupByStore = new WeakMap<DovetPluginStore, DovetSendDeduplicator>();

export function getDovetSendDeduplicator(store: DovetPluginStore): DovetSendDeduplicator {
  let dedup = dedupByStore.get(store);
  if (!dedup) {
    dedup = new DovetSendDeduplicator();
    dedupByStore.set(store, dedup);
  }
  return dedup;
}
