/**
 * Bounded TTL in-flight & completed receipt deduplicator for Dovet send routes (`dovet-send-dedup.ts`).
 * - Keys entries by `(serverUrl, room, operation, clientMessageId)` so cross-relay/cross-room sends stay isolated.
 * - Coalesces concurrent retries, serves cached receipts within TTL, and reconciles uncertain upstream drops via `listMessages`.
 * Author: Tanner
 */
import type { DovetDeliverResult, DovetMessageItem } from '@osmat/protocol';
import { DovetRelayClient, DovetRelayError } from '@osmat/plugins';

export type DovetSendOperation = 'text' | 'upload' | 'deliver-workspace-file';

export interface DovetDedupKey {
  serverUrl: string;
  room: string;
  operation: DovetSendOperation;
  clientMessageId: string;
}

interface CompletedEntry<T> {
  value: T;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_ENTRIES = 512;
const CLIENT_MSG_ID_MAX_LEN = 128;

export function normalizeClientMessageId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim();
  if (!cleaned || cleaned.length > CLIENT_MSG_ID_MAX_LEN) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(cleaned)) return undefined;
  return cleaned;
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

export function buildDeliverResultFromMessage(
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
  } catch {
    return null;
  }
}

export class DovetSendDeduplicator {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly completed = new Map<string, CompletedEntry<unknown>>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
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

  public hasInFlight(key: DovetDedupKey): boolean {
    return this.inFlight.has(this.compositeKey(key));
  }

  public async run<T>(
    key: DovetDedupKey,
    execute: () => Promise<T>,
    reconcile?: () => Promise<T | null>,
  ): Promise<T> {
    const nowMs = this.now();
    this.prune(nowMs);
    const k = this.compositeKey(key);

    const cached = this.completed.get(k);
    if (cached && cached.expiresAt > nowMs) {
      return cached.value as T;
    }

    const active = this.inFlight.get(k);
    if (active) {
      return active as Promise<T>;
    }

    const shouldReconcile = Boolean(reconcile && (this.uncertain.get(k) ?? 0) > nowMs);
    const task = (async (): Promise<T> => {
      if (shouldReconcile && reconcile) {
        const reconciled = await reconcile();
        if (reconciled !== null) {
          this.uncertain.delete(k);
          this.completed.set(k, { value: reconciled, expiresAt: this.now() + this.ttlMs });
          this.prune(this.now());
          return reconciled;
        }
      }
      try {
        const result = await execute();
        this.uncertain.delete(k);
        this.completed.set(k, { value: result, expiresAt: this.now() + this.ttlMs });
        this.prune(this.now());
        return result;
      } catch (err) {
        if (isUncertainFailure(err)) {
          this.uncertain.set(k, this.now() + this.ttlMs);
          this.prune(this.now());
        }
        throw err;
      }
    })();

    this.inFlight.set(k, task);
    try {
      return await task;
    } finally {
      if (this.inFlight.get(k) === task) {
        this.inFlight.delete(k);
      }
    }
  }
}
