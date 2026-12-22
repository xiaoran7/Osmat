import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deliverWorkspaceFileRemote,
  sendDovetTextRemote,
  uploadDovetFileRemote,
} from '../src/lib/dovetPluginClient';
import { createDovetClientMessageId } from '../src/state/useDovetPluginStore';

describe('Web Dovet idempotency key client & store helpers', () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('sends X-Dovet-Idempotency-Key and body clientMessageId for text, upload, and workspace deliver', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url: String(input), headers, body: init?.body });
      return new Response(JSON.stringify({ ok: true, room: 'osmat', sender: 'osmat', senderName: 'Osma', textMessageId: 1 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const textRes = await sendDovetTextRemote({
      text: 'hello',
      room: 'osmat',
      clientMessageId: 'cmid-text-1',
    });
    expect(textRes.ok).toBe(true);
    expect(calls[0]?.headers['X-Dovet-Idempotency-Key']).toBe('cmid-text-1');
    expect(JSON.parse(String(calls[0]?.body))).toMatchObject({ text: 'hello', room: 'osmat', clientMessageId: 'cmid-text-1' });

    const blob = new Blob(['abc'], { type: 'text/plain' });
    const uploadRes = await uploadDovetFileRemote({
      file: blob,
      fileName: 'a.txt',
      room: 'osmat',
      clientMessageId: 'cmid-upload-1',
    });
    expect(uploadRes.ok).toBe(true);
    expect(calls[1]?.headers['X-Dovet-Idempotency-Key']).toBe('cmid-upload-1');

    const wsRes = await deliverWorkspaceFileRemote({
      path: 'out/app.apk',
      room: 'osmat',
      clientMessageId: 'cmid-ws-1',
    });
    expect(wsRes.ok).toBe(true);
    expect(calls[2]?.headers['X-Dovet-Idempotency-Key']).toBe('cmid-ws-1');
    expect(JSON.parse(String(calls[2]?.body))).toMatchObject({ path: 'out/app.apk', clientMessageId: 'cmid-ws-1' });
  });

  it('generates distinct non-empty clientMessageId values', () => {
    const a = createDovetClientMessageId();
    const b = createDovetClientMessageId();
    expect(a).toMatch(/^dovet-/);
    expect(b).toMatch(/^dovet-/);
    expect(a).not.toBe(b);
  });
});
