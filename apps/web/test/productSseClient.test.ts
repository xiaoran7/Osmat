/**
 * Regression tests for strict non-terminal EOF handling in `streamProductRun`.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PRODUCT_SETTINGS,
  streamProductRun,
  type NormalizedRunStreamEvent,
  type StreamProductRunParams,
} from '../src/state/productSseClient';

const encoder = new TextEncoder();

function makeSseResponse(chunks: string[], headers: Record<string, string> = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', ...headers },
  });
}

function baseStreamParams(
  signal: AbortSignal,
  onEvent: (ev: NormalizedRunStreamEvent) => void,
  overrides: Partial<StreamProductRunParams> = {},
): StreamProductRunParams {
  return {
    connectionMode: 'server-hub',
    streamUrl: 'http://127.0.0.1:4390/v1/runs/stream',
    runId: 'run-eof-1',
    sessionId: 'sess-eof-1',
    prompt: 'hello',
    modelId: 'gpt-5.4',
    harnessMode: 'pi-sovereign',
    executionPlane: 'cloud-hub',
    effort: '',
    settings: DEFAULT_PRODUCT_SETTINGS,
    hostCapabilities: { platform: 'browser', workspaceRoot: '' },
    models: [],
    signal,
    onEvent,
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('streamProductRun strict EOF', () => {
  it('throws an explicit incomplete-stream error on clean EOF before run_start without x-osmat-run-id', async () => {
    const fetchMock = vi.fn(async () => makeSseResponse([]));
    vi.stubGlobal('fetch', fetchMock);

    const events: NormalizedRunStreamEvent[] = [];
    await expect(
      streamProductRun(baseStreamParams(new AbortController().signal, (ev) => events.push(ev))),
    ).rejects.toThrow('SSE stream ended before completion');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
  });

  it('throws an explicit incomplete-stream error on clean EOF with only keepalive/non-terminal frames and no run ID header', async () => {
    const fetchMock = vi.fn(async () => makeSseResponse([': keepalive\n\n']));
    vi.stubGlobal('fetch', fetchMock);

    const events: NormalizedRunStreamEvent[] = [];
    await expect(
      streamProductRun(baseStreamParams(new AbortController().signal, (ev) => events.push(ev))),
    ).rejects.toThrow('SSE stream ended before completion');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
  });

  it('throws an incomplete-stream error after run_start clean EOF when /v1/runs/:runId/events returns 404', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/runs/stream')) {
        return makeSseResponse(
          ['id: 1\nevent: run_start\ndata: {"type":"run_start","runId":"srv-run-404","sessionId":"sess-eof-1","modelId":"gpt-5.4","resolvedMode":"pi-sovereign","executionPlane":"cloud-hub","timestamp":"2026-12-28T00:00:00Z"}\n\n'],
          { 'x-osmat-run-id': 'srv-run-404', 'x-osmat-session-id': 'sess-eof-1' },
        );
      }
      if (url.includes('/v1/runs/srv-run-404/events')) {
        return Response.json({ ok: false, error: 'run_not_found' }, { status: 404 });
      }
      return Response.json({ ok: false }, { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const events: NormalizedRunStreamEvent[] = [];
    await expect(
      streamProductRun(baseStreamParams(new AbortController().signal, (ev) => events.push(ev))),
    ).rejects.toThrow('SSE stream ended before completion');

    expect(events.map((e) => e.type)).toEqual(['run_start']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('resolves cleanly on run_done or explicit AbortSignal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        makeSseResponse([
          'event: run_done\ndata: {"type":"run_done","runId":"r-ok","sessionId":"sess-eof-1","turnsExecuted":1,"resolvedModel":"gpt-5.4","finalText":"ok"}\n\n',
        ]),
      ),
    );

    const events: NormalizedRunStreamEvent[] = [];
    await expect(
      streamProductRun(baseStreamParams(new AbortController().signal, (ev) => events.push(ev))),
    ).resolves.toBeUndefined();
    expect(events.map((e) => e.type)).toEqual(['run_done']);

    const ctrl = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        ctrl.abort();
        return makeSseResponse([]);
      }),
    );
    await expect(
      streamProductRun(baseStreamParams(ctrl.signal, () => {})),
    ).resolves.toBeUndefined();
  });
});
