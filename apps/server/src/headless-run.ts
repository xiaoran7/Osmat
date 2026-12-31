/**
 * Runs `POST /v1/runs/stream` in-process without an HTTP client (`headless-run.ts`).
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import type { OsmatProductRouteOptions } from './routes-product.js';
import { SUPERSEDED_IN_SESSION } from './product-run-registry.js';
import { handleProductRuntimeRoute } from './routes-product-runtime.js';
import type { OsmatHubStore } from './store.js';

export interface HeadlessRunResult {
  ok: boolean;
  reply?: string;
  error?: string;
  /** Another run in the same conversation, such as a message the user sent, replaced this one. */
  superseded?: boolean;
}

/** Nobody is watching when these runs start, so a conversation's full access is never carried over. */
export function unattendedPolicy(harnessMode: string | undefined): 'strict' | 'auto' {
  return harnessMode === 'omo-guarded' ? 'strict' : 'auto';
}

/** Accepts the response surface used by `sendJson` and the SSE sink; the event frames themselves are dropped. */
class DiscardedResponse extends PassThrough {
  statusCode = 200;
  errorBody = '';
  headersSent = false;
  private readonly headers = new Map<string, unknown>();

  constructor() {
    super();
    this.on('data', (chunk: Buffer) => {
      if (this.statusCode >= 400) this.errorBody += chunk.toString('utf8');
    });
  }

  writeHead(statusCode: number): this {
    this.statusCode = statusCode;
    this.headersSent = true;
    return this;
  }

  flushHeaders(): void {}
  setHeader(name: string, value: unknown): this { this.headers.set(name.toLowerCase(), value); return this; }
  getHeader(name: string): unknown { return this.headers.get(name.toLowerCase()); }
  removeHeader(name: string): void { this.headers.delete(name.toLowerCase()); }
}

export async function executeHeadlessRun(
  store: OsmatHubStore,
  options: OsmatProductRouteOptions,
  body: { runId: string; sessionId: string; prompt: string } & Record<string, unknown>,
): Promise<HeadlessRunResult> {
  const { productStore } = options;
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { 'content-type': 'application/json' }, method: 'POST' }) as unknown as IncomingMessage;
  const res = new DiscardedResponse();
  const earlier = new Set(productStore.getSession(body.sessionId)?.entries.map((entry) => entry.id));
  try {
    await handleProductRuntimeRoute(req, res as unknown as ServerResponse, '/v1/runs/stream', 'POST', store, options);
  } finally {
    res.destroy();
  }
  if (res.statusCode >= 400) {
    const detail = res.errorBody && JSON.parse(res.errorBody).message;
    return { ok: false, error: `运行请求被拒绝（HTTP ${res.statusCode}）。${detail || ''}` };
  }
  const events = productStore.subscribeRunEvents(body.runId, 0, () => {}).replay;
  const last = events.findLast(({ event }) => event.type === 'run_done' || event.type === 'run_error')?.event;
  if (last?.type !== 'run_done') {
    const superseded = events.some(({ event }) => event.type === 'run_error' && event.message === SUPERSEDED_IN_SESSION);
    return { ok: false, superseded, error: last?.type === 'run_error' ? last.message : '运行结束时没有返回结果。' };
  }
  const pending = store.listApprovals().find((approval) => approval.runId === body.runId && approval.status === 'pending');
  if (pending) return { ok: false, error: `运行需要人工确认，尚未完成。\n${pending.detail}` };
  const reply = productStore.getSession(body.sessionId)?.entries.findLast((entry) => !earlier.has(entry.id) && entry.kind === 'assistant' && entry.content?.trim());
  return { ok: true, reply: reply?.content?.trim() };
}
