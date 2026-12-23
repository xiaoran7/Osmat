/**
 * Regression tests for server-side `tool_output_delta` SSE coalescing (`product-run-stream.ts`).
 * Author: Tanner
 */
import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import type { RunStreamSseEvent } from '@osmat/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDetachedRunEventSink } from '../src/product-run-stream.js';
import { ProductStore } from '../src/product-store.js';
import type { OsmatHubStore } from '../src/store.js';

interface ParsedSseFrame {
  id: number;
  event: string;
  data: RunStreamSseEvent;
}

class MockSseResponse extends EventEmitter {
  writableEnded = false;
  readonly rawChunks: string[] = [];

  write(chunk: string): boolean {
    if (!this.writableEnded) this.rawChunks.push(chunk);
    return true;
  }

  end(): this {
    this.writableEnded = true;
    return this;
  }

  getFrames(): ParsedSseFrame[] {
    const joined = this.rawChunks.join('');
    const frames: ParsedSseFrame[] = [];
    for (const block of joined.split('\n\n')) {
      const lines = block.split('\n').filter((line) => line && !line.startsWith(':'));
      if (lines.length === 0) continue;
      let id = 0;
      let event = '';
      let dataRaw = '';
      for (const line of lines) {
        if (line.startsWith('id: ')) id = Number.parseInt(line.slice(4), 10);
        else if (line.startsWith('event: ')) event = line.slice(7);
        else if (line.startsWith('data: ')) dataRaw = line.slice(6);
      }
      if (event && dataRaw) {
        frames.push({ id, event, data: JSON.parse(dataRaw) as RunStreamSseEvent });
      }
    }
    return frames;
  }
}

function createHarness() {
  const productStore = new ProductStore();
  const runCtrl = productStore.registerRun('run_coalesce_1', 'sess_coalesce_1');
  const res = new MockSseResponse();
  const mockHubStore = { upsertApproval: vi.fn() } as unknown as OsmatHubStore;
  const sink = createDetachedRunEventSink({
    runId: runCtrl.runId,
    sessionId: 'sess_coalesce_1',
    res: res as unknown as ServerResponse,
    store: mockHubStore,
    options: { productStore } as unknown as Parameters<typeof createDetachedRunEventSink>[0]['options'],
  });
  return { productStore, runCtrl, res, sink };
}

describe('product-run-stream tool_output_delta coalescing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces 200 rapid tool_output_delta chunks within 16ms into a single SSE frame when <= 4096 bytes', () => {
    vi.useFakeTimers();
    const { productStore, res, sink } = createHarness();
    try {
      const expectedParts: string[] = [];
      for (let i = 0; i < 200; i += 1) {
        const chunk = `line_${String(i).padStart(3, '0')}\n`; // 9 bytes each -> 1800 bytes total
        expectedParts.push(chunk);
        sink.publishEvent({
          type: 'tool_output_delta',
          sessionId: 'sess_coalesce_1',
          turn: 1,
          toolCallId: 'tc_1',
          toolName: 'exec_shell',
          stream: 'stdout',
          delta: chunk,
        });
      }

      // Nothing flushed before the 16ms window expires
      expect(res.getFrames()).toHaveLength(0);

      vi.advanceTimersByTime(16);

      const frames = res.getFrames();
      expect(frames).toHaveLength(1);
      expect(frames[0]!.event).toBe('tool_output_delta');
      expect(frames[0]!.data).toEqual({
        type: 'tool_output_delta',
        sessionId: 'sess_coalesce_1',
        turn: 1,
        toolCallId: 'tc_1',
        toolName: 'exec_shell',
        stream: 'stdout',
        delta: expectedParts.join(''),
      });
    } finally {
      sink.cleanup();
      productStore.close();
    }
  });

  it('splits 200 rapid tool_output_delta chunks at the 4096-byte boundary while preserving order', () => {
    vi.useFakeTimers();
    const { productStore, res, sink } = createHarness();
    try {
      const expectedParts: string[] = [];
      for (let i = 0; i < 200; i += 1) {
        const chunk = `${String(i).padStart(3, '0')}_${'x'.repeat(25)}\n`; // 30 bytes each -> 6000 bytes total
        expectedParts.push(chunk);
        sink.publishEvent({
          type: 'tool_output_delta',
          sessionId: 'sess_coalesce_1',
          turn: 1,
          toolCallId: 'tc_big',
          toolName: 'exec_shell',
          stream: 'stdout',
          delta: chunk,
        });
      }

      // First 136 chunks (4080 bytes) flushed immediately when chunk 137 would exceed 4096 bytes
      expect(res.getFrames()).toHaveLength(1);
      expect(Buffer.byteLength((res.getFrames()[0]!.data as Extract<RunStreamSseEvent, { type: 'tool_output_delta' }>).delta, 'utf8')).toBeLessThanOrEqual(4096);

      vi.advanceTimersByTime(16);

      const frames = res.getFrames();
      expect(frames).toHaveLength(2);
      const combined = frames
        .map((f) => (f.data as Extract<RunStreamSseEvent, { type: 'tool_output_delta' }>).delta)
        .join('');
      expect(combined).toBe(expectedParts.join(''));
      for (const frame of frames) {
        const payload = (frame.data as Extract<RunStreamSseEvent, { type: 'tool_output_delta' }>).delta;
        expect(Buffer.byteLength(payload, 'utf8')).toBeLessThanOrEqual(4096);
      }
    } finally {
      sink.cleanup();
      productStore.close();
    }
  });

  it('flushes buffered tool_output_delta in order before stream switch, toolCallId switch, tool_end, or run_done', () => {
    vi.useFakeTimers();
    const { productStore, res, sink } = createHarness();
    try {
      sink.publishEvent({
        type: 'tool_output_delta',
        sessionId: 'sess_coalesce_1',
        turn: 1,
        toolCallId: 'tc_1',
        toolName: 'exec_shell',
        stream: 'stdout',
        delta: 'out-1\n',
      });
      sink.publishEvent({
        type: 'tool_output_delta',
        sessionId: 'sess_coalesce_1',
        turn: 1,
        toolCallId: 'tc_1',
        toolName: 'exec_shell',
        stream: 'stdout',
        delta: 'out-2\n',
      });
      // Switch stream stdout -> stderr must flush stdout immediately
      sink.publishEvent({
        type: 'tool_output_delta',
        sessionId: 'sess_coalesce_1',
        turn: 1,
        toolCallId: 'tc_1',
        toolName: 'exec_shell',
        stream: 'stderr',
        delta: 'err-1\n',
      });
      // Switch toolCallId must flush stderr immediately
      sink.publishEvent({
        type: 'tool_output_delta',
        sessionId: 'sess_coalesce_1',
        turn: 1,
        toolCallId: 'tc_2',
        toolName: 'exec_shell',
        stream: 'stdout',
        delta: 'other-1\n',
      });
      // Lifecycle tool_end must flush tc_2 immediately and emit tool_end without waiting 16ms
      sink.publishEvent({
        type: 'tool_end',
        sessionId: 'sess_coalesce_1',
        turn: 1,
        toolCallId: 'tc_2',
        toolName: 'exec_shell',
        status: 'completed',
        isError: false,
        outputPreview: 'other-1',
        durationMs: 12,
      });

      const frames = res.getFrames();
      expect(frames.map((f) => f.event)).toEqual([
        'tool_output_delta',
        'tool_output_delta',
        'tool_output_delta',
        'tool_end',
      ]);
      expect(frames[0]!.data).toMatchObject({ toolCallId: 'tc_1', stream: 'stdout', delta: 'out-1\nout-2\n' });
      expect(frames[1]!.data).toMatchObject({ toolCallId: 'tc_1', stream: 'stderr', delta: 'err-1\n' });
      expect(frames[2]!.data).toMatchObject({ toolCallId: 'tc_2', stream: 'stdout', delta: 'other-1\n' });
      expect(frames[3]!.data).toMatchObject({ type: 'tool_end', toolCallId: 'tc_2', status: 'completed' });
    } finally {
      sink.cleanup();
      productStore.close();
    }
  });

  it('flushes pending tool_output_delta when cleanup runs before the 16ms timer fires', () => {
    vi.useFakeTimers();
    const { productStore, res, sink } = createHarness();
    try {
      sink.publishEvent({
        type: 'tool_output_delta',
        sessionId: 'sess_coalesce_1',
        turn: 1,
        toolCallId: 'tc_cleanup',
        toolName: 'exec_shell',
        stream: 'stdout',
        delta: 'tail-before-close\n',
      });
      expect(res.getFrames()).toHaveLength(0);

      sink.cleanup();

      const frames = res.getFrames();
      expect(frames).toHaveLength(1);
      expect(frames[0]!.data).toMatchObject({
        type: 'tool_output_delta',
        toolCallId: 'tc_cleanup',
        delta: 'tail-before-close\n',
      });
    } finally {
      productStore.close();
    }
  });
});
