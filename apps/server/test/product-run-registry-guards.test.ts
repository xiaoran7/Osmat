/**
 * Unit tests for controller-identity run registry guards, immutable replay sequencing,
 * and delta-first replay buffer eviction (`product-run-registry.ts`, `product-run-stream.ts`).
 * Author: Tanner
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunStreamSseEvent } from '@osmat/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import { MAX_RUN_BODY_BYTES, ProductRunRegistry, RunIdConflictError } from '../src/product-run-registry.js';
import { createDetachedRunEventSink, handleDetachedRunControlRoute } from '../src/product-run-stream.js';
import { ProductStore } from '../src/product-store.js';
import type { OsmatHubStore } from '../src/store.js';

class MockSseResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string | number | string[]> = {};
  writableEnded = false;
  destroyed = false;
  readonly rawChunks: string[] = [];

  writeHead(statusCode: number, headers?: Record<string, string | number | string[]>): this {
    this.statusCode = statusCode;
    if (headers) this.headers = { ...headers };
    return this;
  }

  flushHeaders(): void {}

  write(chunk: string): boolean {
    if (!this.writableEnded) this.rawChunks.push(chunk);
    return true;
  }

  end(chunk?: string): this {
    if (chunk !== undefined && !this.writableEnded) this.rawChunks.push(chunk);
    this.writableEnded = true;
    return this;
  }
}

function createMockGetRequest(url: string, headers: Record<string, string> = {}): IncomingMessage {
  return { url, method: 'GET', headers } as unknown as IncomingMessage;
}

describe('ProductRunRegistry controller-identity guards and immutable replay', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('releases finished replay while idle without shortening a replacement run’s window', () => {
    vi.useFakeTimers();
    const registry = new ProductRunRegistry();
    const retained = (registry as unknown as { recentFinished: Map<string, unknown> }).recentFinished;
    registry.registerRun('reused', 'one');
    registry.finishRun('reused');
    registry.registerRun('aborted', 'two');
    registry.abortSessionRun('two');
    vi.advanceTimersByTime(20_000);
    registry.registerRun('reused', 'one');
    registry.pushRunEvent('reused', { type: 'run_error', sessionId: 'one', turn: 1, message: 'new' });
    registry.finishRun('reused');
    vi.advanceTimersByTime(40_001);
    expect([...retained.keys()]).toEqual(['reused']);
    expect(registry.subscribeRun('reused', 0, () => {}).replay[0]?.event).toMatchObject({ message: 'new' });
    vi.advanceTimersByTime(20_000);
    expect(retained.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('prevents a superseded run sharing runId from mutating replacement run state', () => {
    const registry = new ProductRunRegistry();
    const ctrl1 = registry.registerRun('shared_run', 'sess_guard');
    const ctrl2 = registry.registerRun('shared_run', 'sess_guard');

    expect(ctrl1.abortController.signal.aborted).toBe(true);
    expect(ctrl2.status).toBe('running');
    expect(registry.getActiveRun('shared_run')).toBe(ctrl2);

    const enqueued = registry.enqueueSteer('shared_run', { role: 'user', content: 'keep steer for ctrl2' });
    expect(enqueued).toEqual({ queuedCount: 1, sessionId: 'sess_guard' });

    // Stale controller mutations must be no-ops
    const staleSeq = registry.pushRunEvent(
      'shared_run',
      { type: 'run_error', sessionId: 'sess_guard', turn: 1, message: 'stale teardown error' },
      ctrl1,
    );
    expect(staleSeq).toBe(0);
    expect(ctrl2.events).toHaveLength(0);
    expect(ctrl2.status).toBe('running');

    registry.setPendingApproval(
      'shared_run',
      {
        approvalId: 'appr_stale',
        toolCallId: 'tc_stale',
        toolName: 'exec_shell',
        input: { command: 'echo stale' },
        code: 'SHELL',
        reason: 'stale approval',
        risk: 'high',
        createdAt: new Date().toISOString(),
        resolve: () => {},
      },
      ctrl1,
    );
    expect(ctrl2.pendingApproval).toBeUndefined();
    expect(ctrl2.status).toBe('running');

    expect(registry.drainSteer('shared_run', ctrl1)).toEqual([]);
    expect(ctrl2.steerQueue).toHaveLength(1);

    registry.finishRun('shared_run', ctrl1);
    expect(registry.getActiveRun('shared_run')).toBe(ctrl2);

    // Replacement controller retains full control
    expect(registry.drainSteer('shared_run', ctrl2)).toEqual([{ role: 'user', content: 'keep steer for ctrl2' }]);
    const liveSeq = registry.pushRunEvent(
      'shared_run',
      { type: 'run_start', sessionId: 'sess_guard', runId: 'shared_run', mode: 'pi-sovereign', modelId: 'm1' },
      ctrl2,
    );
    expect(liveSeq).toBe(1);
    expect(ctrl2.events).toHaveLength(1);
  });

  it('isolates superseded detached sink teardown, pending delta flushes, and approval waiters', async () => {
    vi.useFakeTimers();
    const productStore = new ProductStore();
    const mockHubStore = { upsertApproval: vi.fn() } as unknown as OsmatHubStore;

    const ctrl1 = productStore.registerRun('reused_sink_run', 'sess_sink');
    const res1 = new MockSseResponse();
    const sink1 = createDetachedRunEventSink({
      runId: ctrl1.runId,
      runCtrl: ctrl1,
      sessionId: 'sess_sink',
      res: res1 as unknown as ServerResponse,
      store: mockHubStore,
      options: { productStore } as unknown as Parameters<typeof createDetachedRunEventSink>[0]['options'],
    });
    const waiter1 = sink1.createApprovalWaiter(() => 1, ctrl1.abortController.signal);

    // Buffer a delta in sink1 (not yet flushed) and pause on approval
    sink1.publishEvent({
      type: 'tool_output_delta',
      sessionId: 'sess_sink',
      turn: 1,
      toolCallId: 'tc_old',
      toolName: 'exec_shell',
      stream: 'stdout',
      delta: 'stale-output\n',
    });
    const approval1 = waiter1({
      toolCallId: 'tc_old',
      toolName: 'exec_shell',
      input: { command: 'rm -rf /tmp/x' },
      code: 'SHELL',
      reason: 'old run approval',
      risk: 'high',
    });

    // Supersede with a replacement run reusing the same runId
    const ctrl2 = productStore.registerRun('reused_sink_run', 'sess_sink');
    const res2 = new MockSseResponse();
    const sink2 = createDetachedRunEventSink({
      runId: ctrl2.runId,
      runCtrl: ctrl2,
      sessionId: 'sess_sink',
      res: res2 as unknown as ServerResponse,
      store: mockHubStore,
      options: { productStore } as unknown as Parameters<typeof createDetachedRunEventSink>[0]['options'],
    });

    try {
      expect((await approval1).approved).toBe(false);

      sink2.publishEvent({
        type: 'run_start',
        sessionId: 'sess_sink',
        runId: 'reused_sink_run',
        mode: 'pi-sovereign',
        modelId: 'm2',
      });

      // Stale teardown from run 1: buffered delta flush, run_error, queued approval, and cleanup
      sink1.publishEvent({
        type: 'tool_output_delta',
        sessionId: 'sess_sink',
        turn: 1,
        toolCallId: 'tc_old',
        toolName: 'exec_shell',
        stream: 'stdout',
        delta: 'more-stale-output\n',
      });
      sink1.publishEvent({
        type: 'run_error',
        sessionId: 'sess_sink',
        turn: 1,
        message: 'old run exploded',
      });
      const lateApproval = await waiter1({
        toolCallId: 'tc_old_2',
        toolName: 'write_file',
        input: {},
        code: 'WRITE',
        reason: 'late stale approval',
        risk: 'high',
      });
      expect(lateApproval.approved).toBe(false);
      sink1.cleanup();
      vi.advanceTimersByTime(32);

      // Replacement run must be completely untouched by run 1
      expect(ctrl2.status).toBe('running');
      expect(ctrl2.pendingApproval).toBeUndefined();
      expect(ctrl2.events.map((item) => item.event.type)).toEqual(['run_start']);
    } finally {
      sink2.cleanup();
      productStore.close();
    }
  });

  it('replays only unseen tool_output_delta frames on afterSeq reconnect without duplicating prior chunks', () => {
    const registry = new ProductRunRegistry();
    const ctrl = registry.registerRun('run_replay_exact', 'sess_replay');

    const seq1 = registry.pushRunEvent(
      ctrl.runId,
      {
        type: 'tool_output_delta',
        sessionId: 'sess_replay',
        turn: 1,
        toolCallId: 'tc_shell',
        toolName: 'exec_shell',
        stream: 'stdout',
        delta: 'LINE1\n',
      },
      ctrl,
    );
    const seq2 = registry.pushRunEvent(
      ctrl.runId,
      {
        type: 'tool_output_delta',
        sessionId: 'sess_replay',
        turn: 1,
        toolCallId: 'tc_shell',
        toolName: 'exec_shell',
        stream: 'stdout',
        delta: 'LINE2\n',
      },
      ctrl,
    );

    expect(seq1).toBe(1);
    expect(seq2).toBe(2);

    const sub = registry.subscribeRun(ctrl.runId, 1, () => {});
    try {
      expect(sub.found).toBe(true);
      expect(sub.replay).toHaveLength(1);
      expect(sub.replay[0]!.seq).toBe(2);
      expect(sub.replay[0]!.event).toMatchObject({
        type: 'tool_output_delta',
        toolCallId: 'tc_shell',
        stream: 'stdout',
        delta: 'LINE2\n',
      });
      const combined = 'LINE1\n' + (sub.replay[0]!.event as Extract<RunStreamSseEvent, { type: 'tool_output_delta' }>).delta;
      expect(combined).toBe('LINE1\nLINE2\n');
    } finally {
      sub.unsubscribe();
    }
  });

  it('bounds replay bytes without dropping live output or hiding a gap after finishing', () => {
    const registry = new ProductRunRegistry();
    const ctrl = registry.registerRun('bytes', 'child');
    const live = vi.fn();
    registry.subscribeRun(ctrl.runId, 0, live);
    const push = (delta: string) => registry.pushRunEvent(ctrl.runId, {
      type: 'text_delta', sessionId: ctrl.sessionId, turn: 1, delta,
    }, ctrl);
    for (let index = 0; index < 12; index++) push('图'.repeat(32 * 1024));
    expect(ctrl.bufferedBytes).toBeLessThanOrEqual(1024 * 1024);
    expect(ctrl.maxEvictedSeq).toBeGreaterThan(0);
    const watermark = ctrl.maxEvictedSeq;
    const contiguous = registry.subscribeRun(ctrl.runId, watermark, () => {});
    expect(contiguous.replayGap).toBe(false);
    expect(contiguous.replay[0]?.seq).toBe(watermark + 1);
    const oversized = push('x'.repeat(2 * 1024 * 1024));
    expect(ctrl.events).toHaveLength(0);
    expect(registry.subscribeRun(ctrl.runId, oversized - 1, () => {}).replayGap).toBe(true);
    for (let index = 0; index < 6; index++) push('x'.repeat(64 * 1024));
    registry.pushRunEvent(ctrl.runId, { type: 'run_error', sessionId: 'child', turn: 1, message: 'stopped' });
    registry.finishRun(ctrl.runId, ctrl);
    expect(live).toHaveBeenCalledTimes(20);
    expect(ctrl.bufferedBytes).toBeLessThanOrEqual(256 * 1024);
    const finished = registry.subscribeRun(ctrl.runId, oversized, () => {});
    expect(finished).toMatchObject({ found: true, finished: true, replayGap: true });
    expect(finished.replay.at(-1)?.event.type).toBe('run_error');
    const lone = registry.registerRun('lone', 'child');
    registry.pushRunEvent('lone', { type: 'text_delta', sessionId: 'child', turn: 1, delta: 'x'.repeat(300_000) });
    registry.finishRun('lone');
    expect(lone.bufferedBytes).toBe(0);
    expect(registry.subscribeRun('lone', 0, live).replayGap).toBe(true);
    const error = registry.registerRun('error', 'child');
    registry.pushRunEvent('error', { type: 'run_error', sessionId: 'child', turn: 1, message: 'x'.repeat(1_100_000) });
    registry.finishRun('error');
    expect(error.bufferedBytes).toBeLessThanOrEqual(256 * 1024);
    expect(error.events.at(-1)?.event).toMatchObject({ message: expect.stringContaining('[truncated]') });
  });

  it('evicts oldest delta events before lifecycle events when exceeding 1024 buffered frames', () => {
    const registry = new ProductRunRegistry();
    const ctrl = registry.registerRun('run_evict_deltas', 'sess_evict');

    registry.pushRunEvent(
      ctrl.runId,
      { type: 'run_start', sessionId: 'sess_evict', runId: ctrl.runId, mode: 'pi-sovereign', modelId: 'm1' },
      ctrl,
    );
    registry.pushRunEvent(
      ctrl.runId,
      { type: 'tool_start', sessionId: 'sess_evict', turn: 1, toolCallId: 'tc_1', toolName: 'exec_shell', input: {} },
      ctrl,
    );
    registry.pushRunEvent(
      ctrl.runId,
      {
        type: 'approval_needed',
        sessionId: 'sess_evict',
        turn: 1,
        approvalId: 'appr_1',
        toolCallId: 'tc_1',
        toolName: 'exec_shell',
        input: {},
        risk: 'high',
        code: 'SHELL',
        reason: 'confirm',
      },
      ctrl,
    );

    for (let i = 0; i < 1100; i += 1) {
      registry.pushRunEvent(
        ctrl.runId,
        {
          type: 'tool_output_delta',
          sessionId: 'sess_evict',
          turn: 1,
          toolCallId: 'tc_1',
          toolName: 'exec_shell',
          stream: 'stdout',
          delta: `chunk-${i}\n`,
        },
        ctrl,
      );
    }

    const sub = registry.subscribeRun(ctrl.runId, 0, () => {});
    try {
      expect(sub.replay).toHaveLength(1024);
      expect(sub.replay[0]!.event.type).toBe('run_start');
      expect(sub.replay[1]!.event.type).toBe('tool_start');
      expect(sub.replay[2]!.event.type).toBe('approval_needed');
      // Remaining 1021 entries are the latest tool_output_delta chunks in strictly ascending seq order
      const firstDelta = sub.replay[3]!.event as Extract<RunStreamSseEvent, { type: 'tool_output_delta' }>;
      const lastDelta = sub.replay[1023]!.event as Extract<RunStreamSseEvent, { type: 'tool_output_delta' }>;
      expect(firstDelta.delta).toBe('chunk-79\n');
      expect(lastDelta.delta).toBe('chunk-1099\n');
      for (let i = 1; i < sub.replay.length; i += 1) {
        expect(sub.replay[i]!.seq).toBeGreaterThan(sub.replay[i - 1]!.seq);
      }
    } finally {
      sub.unsubscribe();
    }
  });

  it('tracks maxEvictedSeq and reports replayGap only when cursor falls behind evicted frames', () => {
    const registry = new ProductRunRegistry();
    const ctrl = registry.registerRun('run_gap_watermark', 'sess_gap');

    // seq 1: run_start (preserved at index 0), seq 2..1102: 1101 deltas -> 78 evicted (seq 2..79)
    registry.pushRunEvent(
      ctrl.runId,
      { type: 'run_start', sessionId: 'sess_gap', runId: ctrl.runId, mode: 'pi-sovereign', modelId: 'm1' },
      ctrl,
    );
    for (let i = 0; i < 1101; i += 1) {
      registry.pushRunEvent(
        ctrl.runId,
        {
          type: 'tool_output_delta',
          sessionId: 'sess_gap',
          turn: 1,
          toolCallId: 'tc_gap',
          toolName: 'exec_shell',
          stream: 'stdout',
          delta: `line-${i}\n`,
        },
        ctrl,
      );
    }

    expect(ctrl.maxEvictedSeq).toBe(79);
    expect(ctrl.lastSeq).toBe(1102);

    // Evicted cursors (including negative / NaN normalized to 0) report replayGap and skip live subscription
    for (const cursor of [0, 5, 78, -5, Number.NaN]) {
      const listener = vi.fn();
      const sub = registry.subscribeRun(ctrl.runId, cursor, listener);
      expect(sub.found).toBe(true);
      expect(sub.replayGap).toBe(true);
      expect(sub.oldestRetainedSeq).toBe(80);
      expect(sub.latestSeq).toBe(1102);
      expect(sub.replay.length).toBeGreaterThan(0);
      expect(ctrl.subscribers.has(listener)).toBe(false);
      sub.unsubscribe();
    }

    // Exact contiguous boundary (after === maxEvictedSeq): no gap, starts at seq 80, attaches live listener
    const boundaryListener = vi.fn();
    const boundarySub = registry.subscribeRun(ctrl.runId, 79, boundaryListener);
    try {
      expect(boundarySub.found).toBe(true);
      expect(boundarySub.replayGap).toBe(false);
      expect(boundarySub.oldestRetainedSeq).toBe(80);
      expect(boundarySub.latestSeq).toBe(1102);
      expect(boundarySub.replay[0]!.seq).toBe(80);
      expect(boundarySub.replay.at(-1)!.seq).toBe(1102);
      expect(boundarySub.replay).toHaveLength(1023);
      expect(ctrl.subscribers.has(boundaryListener)).toBe(true);
    } finally {
      boundarySub.unsubscribe();
    }
  });

  it('returns HTTP 410 replay_gap JSON for evicted cursors and HTTP 200 SSE on contiguous boundary', async () => {
    const productStore = new ProductStore();
    const mockHubStore = {} as unknown as OsmatHubStore;
    const options = { productStore } as unknown as Parameters<typeof handleDetachedRunControlRoute>[5];
    const ctrl = productStore.registerRun('run_gap_http', 'sess_gap_http');

    try {
      // seq 1: run_start, seq 2..1102: 1101 deltas -> seq 2..79 evicted, oldestRetainedSeq = 80, latestSeq = 1102
      productStore.pushRunEvent(
        ctrl.runId,
        { type: 'run_start', sessionId: 'sess_gap_http', runId: ctrl.runId, mode: 'pi-sovereign', modelId: 'm1' },
        ctrl,
      );
      for (let i = 0; i < 1101; i += 1) {
        productStore.pushRunEvent(
          ctrl.runId,
          {
            type: 'tool_output_delta',
            sessionId: 'sess_gap_http',
            turn: 1,
            toolCallId: 'tc_http',
            toolName: 'exec_shell',
            stream: 'stdout',
            delta: `chunk-${i}\n`,
          },
          ctrl,
        );
      }

      const evictedCases: Array<{ query: string; expectedAfterSeq: number; headers?: Record<string, string> }> = [
        { query: '?after=0', expectedAfterSeq: 0 },
        { query: '?after=5', expectedAfterSeq: 5 },
        { query: '?after=78', expectedAfterSeq: 78 },
        { query: '?after=-12', expectedAfterSeq: 0 },
        { query: '?after=not-a-number', expectedAfterSeq: 0 },
        { query: '', expectedAfterSeq: 5, headers: { 'last-event-id': '5' } },
      ];

      for (const testCase of evictedCases) {
        const res = new MockSseResponse();
        const handled = await handleDetachedRunControlRoute(
          createMockGetRequest(`/v1/runs/${ctrl.runId}/events${testCase.query}`, testCase.headers),
          res as unknown as ServerResponse,
          `/v1/runs/${ctrl.runId}/events`,
          'GET',
          mockHubStore,
          options,
        );
        expect(handled).toBe(true);
        expect(res.statusCode).toBe(410);
        expect(String(res.headers['Content-Type'] ?? '')).toContain('application/json');
        expect(res.writableEnded).toBe(true);
        expect(JSON.parse(res.rawChunks.join(''))).toEqual({
          ok: false,
          error: 'replay_gap',
          resyncRequired: true,
          runId: ctrl.runId,
          afterSeq: testCase.expectedAfterSeq,
          oldestRetainedSeq: 80,
          latestSeq: 1102,
          finished: false,
          message: `Requested cursor ${testCase.expectedAfterSeq} was evicted from run replay buffer; resync session state.`,
        });
        expect(ctrl.subscribers.size).toBe(0);
      }

      // Contiguous boundary after=79 streams HTTP 200 SSE starting at id: 80
      const okRes = new MockSseResponse();
      const handledOk = await handleDetachedRunControlRoute(
        createMockGetRequest(`/v1/runs/${ctrl.runId}/events?after=79`),
        okRes as unknown as ServerResponse,
        `/v1/runs/${ctrl.runId}/events`,
        'GET',
        mockHubStore,
        options,
      );
      expect(handledOk).toBe(true);
      expect(okRes.statusCode).toBe(200);
      expect(String(okRes.headers['Content-Type'] ?? '')).toContain('text/event-stream');
      expect(okRes.rawChunks[0]).toMatch(/^id: 80\n/);
      okRes.emit('close');
      expect(ctrl.subscribers.size).toBe(0);
    } finally {
      productStore.close();
    }
  });

  it('reports finished: true in HTTP 410 replay_gap JSON once an evicted run completes', async () => {
    const productStore = new ProductStore();
    const mockHubStore = {} as unknown as OsmatHubStore;
    const options = { productStore } as unknown as Parameters<typeof handleDetachedRunControlRoute>[5];
    const ctrl = productStore.registerRun('run_gap_finished', 'sess_gap_finished');

    try {
      productStore.pushRunEvent(
        ctrl.runId,
        { type: 'run_start', sessionId: 'sess_gap_finished', runId: ctrl.runId, mode: 'pi-sovereign', modelId: 'm1' },
        ctrl,
      );
      for (let i = 0; i < 1101; i += 1) {
        productStore.pushRunEvent(
          ctrl.runId,
          {
            type: 'text_delta',
            sessionId: 'sess_gap_finished',
            turn: 1,
            delta: `chunk-${i}`,
          },
          ctrl,
        );
      }
      productStore.pushRunEvent(
        ctrl.runId,
        { type: 'run_done', sessionId: 'sess_gap_finished', turnsExecuted: 1, resolvedModel: 'm1' },
        ctrl,
      );
      productStore.finishRun(ctrl.runId, 'completed', ctrl);

      const res = new MockSseResponse();
      const handled = await handleDetachedRunControlRoute(
        createMockGetRequest(`/v1/runs/${ctrl.runId}/events?after=0`),
        res as unknown as ServerResponse,
        `/v1/runs/${ctrl.runId}/events`,
        'GET',
        mockHubStore,
        options,
      );
      expect(handled).toBe(true);
      expect(res.statusCode).toBe(410);
      expect(JSON.parse(res.rawChunks.join(''))).toEqual({
        ok: false,
        error: 'replay_gap',
        resyncRequired: true,
        runId: ctrl.runId,
        afterSeq: 0,
        oldestRetainedSeq: 81,
        latestSeq: 1103,
        finished: true,
        message: 'Requested cursor 0 was evicted from run replay buffer; resync session state.',
      });
    } finally {
      productStore.close();
    }
  });

  it('falls back to FIFO eviction when no delta exists within the eviction prefix', () => {
    const registry = new ProductRunRegistry();
    const ctrl = registry.registerRun('run_bounded_prefix', 'sess_bounded');

    for (let i = 1; i <= 900; i += 1) {
      registry.pushRunEvent(
        ctrl.runId,
        { type: 'turn_start', sessionId: 'sess_bounded', turn: i, maxTurns: 2000 },
        ctrl,
      );
    }
    for (let i = 0; i < 125; i += 1) {
      registry.pushRunEvent(
        ctrl.runId,
        { type: 'text_delta', sessionId: 'sess_bounded', turn: 900, delta: `tail-${i}` },
        ctrl,
      );
    }

    expect(ctrl.maxEvictedSeq).toBe(1);
    expect(ctrl.events.filter((item) => item.seq < ctrl.maxEvictedSeq)).toHaveLength(0);
    expect(ctrl.events.filter((item) => item.seq > ctrl.maxEvictedSeq)).toHaveLength(1024);

    const sub = registry.subscribeRun(ctrl.runId, 800, () => {});
    try {
      expect(sub.found).toBe(true);
      expect(sub.replayGap).toBe(false);
      expect(sub.oldestRetainedSeq).toBe(2);
      expect(sub.latestSeq).toBe(1025);
      expect(sub.replay).toHaveLength(225);
    } finally {
      sub.unsubscribe();
    }
  });

  it('enforces MAX_RUN_BODY_BYTES across queued PDF document dataBase64 and UTF-8 extractedText bytes', () => {
    const registry = new ProductRunRegistry();
    const ctrl = registry.registerRun('run_pdf_cap', 'sess_pdf_cap');

    const chunkBase64 = 'A'.repeat(8 * 1024 * 1024);
    for (let i = 0; i < 3; i += 1) {
      const ok = registry.enqueueSteer(ctrl.runId, {
        role: 'user',
        content: `pdf-${i}`,
        documents: [{ mediaType: 'application/pdf', dataBase64: chunkBase64, name: `doc-${i}.pdf` }],
      });
      expect(ok).toEqual({ queuedCount: i + 1, sessionId: 'sess_pdf_cap' });
    }

    // 4th 8 MiB PDF plus prior 24 MiB + content bytes exceeds 32 MiB cap
    const overCap = registry.enqueueSteer(ctrl.runId, {
      role: 'user',
      content: 'pdf-overflow',
      documents: [{ mediaType: 'application/pdf', dataBase64: chunkBase64, name: 'doc-3.pdf' }],
    });
    expect(overCap).toEqual({ error: 'payload_too_large', status: 413 });
    expect(ctrl.steerQueue).toHaveLength(3);

    // Exact boundary and +1 byte overflow using multi-byte UTF-8 extractedText ('中文' = 6 UTF-8 bytes)
    const content = 'hi';
    const utf8Text = '中文';
    const exactBase64 = 'B'.repeat(MAX_RUN_BODY_BYTES - Buffer.byteLength(content) - Buffer.byteLength(utf8Text));

    const exactCtrl = registry.registerRun('run_pdf_exact', 'sess_pdf_exact');
    const exactRes = registry.enqueueSteer(exactCtrl.runId, {
      role: 'user',
      content,
      documents: [{ mediaType: 'application/pdf', dataBase64: exactBase64, name: 'exact.pdf', extractedText: utf8Text }],
    });
    expect(exactRes).toEqual({ queuedCount: 1, sessionId: 'sess_pdf_exact' });

    const overUtf8Ctrl = registry.registerRun('run_pdf_utf8_over', 'sess_pdf_utf8_over');
    const overUtf8Res = registry.enqueueSteer(overUtf8Ctrl.runId, {
      role: 'user',
      content,
      documents: [{ mediaType: 'application/pdf', dataBase64: `${exactBase64}C`, name: 'over.pdf', extractedText: utf8Text }],
    });
    expect(overUtf8Res).toEqual({ error: 'payload_too_large', status: 413 });
    expect(overUtf8Ctrl.steerQueue).toHaveLength(0);
  });

  it('rejects cross-session runId collision without aborting either session or evicting recentFinished', () => {
    const registry = new ProductRunRegistry();
    const ctrlA = registry.registerRun('shared_cross_run', 'sess_alpha');
    registry.pushRunEvent(
      ctrlA.runId,
      { type: 'run_start', sessionId: 'sess_alpha', runId: ctrlA.runId, mode: 'pi-sovereign', modelId: 'm1' },
      ctrlA,
    );
    const ctrlB = registry.registerRun('beta_active_run', 'sess_beta');
    const finished = registry.registerRun('finished_other', 'sess_gamma');
    registry.finishRun(finished.runId, finished);

    let thrown: unknown;
    try {
      registry.registerRun('shared_cross_run', 'sess_beta');
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(RunIdConflictError);
    const conflict = thrown as RunIdConflictError;
    expect(conflict.code).toBe('run_id_conflict');
    expect(conflict.runId).toBe('shared_cross_run');
    expect(conflict.message).not.toContain('sess_alpha');

    // Neither Session A nor Session B's own active run is aborted; replay & finished entries stay intact
    expect(ctrlA.abortController.signal.aborted).toBe(false);
    expect(ctrlB.abortController.signal.aborted).toBe(false);
    expect(registry.getActiveRun('shared_cross_run')).toBe(ctrlA);
    expect(registry.getActiveRun('beta_active_run')).toBe(ctrlB);
    expect(ctrlA.events).toHaveLength(1);
    expect(registry.subscribeRun('finished_other', 0, () => {}).found).toBe(true);
  });

  it('preserves same-session superseding and compareGroupId sibling runs alongside cross-session guard', () => {
    const registry = new ProductRunRegistry();
    const cmp1 = registry.registerRun('cmp_run_1', 'sess_cmp', { compareGroupId: 'grp_1' });
    const cmp2 = registry.registerRun('cmp_run_2', 'sess_cmp', { compareGroupId: 'grp_1' });

    expect(cmp1.abortController.signal.aborted).toBe(false);
    expect(cmp2.abortController.signal.aborted).toBe(false);
    expect(() => registry.registerRun('cmp_run_1', 'sess_other', { compareGroupId: 'grp_1' })).toThrow(RunIdConflictError);
    expect(cmp1.abortController.signal.aborted).toBe(false);

    // Same-session reuse of an active runId still supersedes cleanly
    const replacement = registry.registerRun('cmp_run_1', 'sess_cmp');
    expect(cmp1.abortController.signal.aborted).toBe(true);
    expect(cmp2.abortController.signal.aborted).toBe(true);
    expect(replacement.abortController.signal.aborted).toBe(false);
    expect(registry.getActiveRun('cmp_run_1')).toBe(replacement);
  });

  it('returns HTTP 409 run_id_conflict on cross-session POST /v1/runs/stream and preserves replay events', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'osmat-run-conflict-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'osmat-run-conflict-ws-'));
    const srv = createOsmatServer({
      port: 0,
      dataDir,
      workspaceDir,
      autoStartRunner: false,
      skipAdbProbe: true,
    });
    try {
      const { url } = await srv.start(0, '127.0.0.1');
      const sessA = srv.productStore.createSession({ sessionId: 'sess_alpha_http', title: 'Alpha', workspacePath: workspaceDir });
      const sessB = srv.productStore.createSession({ sessionId: 'sess_beta_http', title: 'Beta', workspacePath: workspaceDir });

      const ctrlA = srv.productStore.registerRun('shared_client_run_1', sessA.sessionId);
      srv.productStore.pushRunEvent(
        ctrlA.runId,
        { type: 'run_start', sessionId: sessA.sessionId, runId: ctrlA.runId, mode: 'pi-sovereign', modelId: 'gpt-5.4' },
        ctrlA,
      );
      srv.productStore.pushRunEvent(
        ctrlA.runId,
        { type: 'text_delta', sessionId: sessA.sessionId, turn: 1, delta: 'alpha-live-chunk' },
        ctrlA,
      );
      const ctrlB = srv.productStore.registerRun('beta_existing_run', sessB.sessionId);

      const res = await fetch(`${url}/v1/runs/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: sessB.sessionId,
          runId: 'shared_client_run_1',
          prompt: 'attempt collision from beta',
          modelId: 'gpt-5.4',
        }),
      });
      expect(res.status).toBe(409);
      const payload = (await res.json()) as { ok: boolean; error: string; runId: string; message: string };
      expect(payload).toMatchObject({
        ok: false,
        error: 'run_id_conflict',
        runId: 'shared_client_run_1',
      });
      expect(JSON.stringify(payload)).not.toContain('sess_alpha_http');

      // Session A and Session B's own active run both remain alive
      expect(ctrlA.abortController.signal.aborted).toBe(false);
      expect(ctrlB.abortController.signal.aborted).toBe(false);

      // GET /v1/runs/:runId/events still replays Session A's intact events
      const replayAbort = new AbortController();
      const replayRes = await fetch(`${url}/v1/runs/shared_client_run_1/events?after=0`, {
        signal: replayAbort.signal,
      });
      expect(replayRes.status).toBe(200);
      const reader = replayRes.body!.getReader();
      const decoder = new TextDecoder();
      let sseText = '';
      while (!sseText.includes('alpha-live-chunk')) {
        const { done, value } = await reader.read();
        if (done) break;
        sseText += decoder.decode(value, { stream: true });
      }
      replayAbort.abort();
      await reader.cancel().catch(() => {});

      expect(sseText).toContain('sess_alpha_http');
      expect(sseText).toContain('alpha-live-chunk');
      expect(sseText).not.toContain('sess_beta_http');
    } finally {
      await srv.shutdown();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
