/**
 * ACP Prompt Image Extraction & Forwarding Regression Suite (`acp-prompt-images.test.ts`).
 * Covers unit extraction (`extractPromptPayload`), standalone `OsmatAcpServer`, and the
 * zero-dependency plugin bridge (`buildOsmatAcpBridgeScript`) for image-only, empty-text + image,
 * text + image, and empty-input `-32602` rejection.
 * Author: Tanner
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MAX_IMAGE_FILE_BYTES,
  MAX_IMAGE_TOTAL_BYTES,
  type WireImageAttachment,
  type WireUserMessage,
} from '@osmat/protocol';
import { OsmatAcpServer } from '../src/acp-server.js';
import { DEFAULT_ACP_IMAGE_PROMPT, extractPromptPayload } from '../src/acp-session-helpers.js';
import { buildOsmatAcpBridgeScript } from '../src/osmat-acp-plugin-bridge.js';
import { SERVER_VERSION } from '../src/routes-v2.js';

// 1x1 transparent PNG
const SAMPLE_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const SAMPLE_JPEG_B64 = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
const SAMPLE_WEBP_B64 = 'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';

const IMAGE_VALIDATION_ERROR =
  'Invalid params: image attachments must be PNG/JPEG/WebP/GIF within size limits.';

describe('ACP prompt payload extraction (unit)', () => {
  it('extracts ACP, Anthropic, and WireImageAttachment image blocks alongside text', () => {
    const payload = extractPromptPayload({
      prompt: [
        { type: 'text', text: 'Diagnose these screenshots' },
        { type: 'image', mimeType: 'IMAGE/PNG', data: `${SAMPLE_PNG_B64}\n` },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: SAMPLE_JPEG_B64 } },
        { mediaType: 'image/webp', dataBase64: SAMPLE_WEBP_B64, name: 'shot.webp' },
      ],
    });
    expect(payload.text).toBe('Diagnose these screenshots');
    expect(payload.rawImageCount).toBe(3);
    expect(payload.images).toEqual([
      { mediaType: 'image/png', dataBase64: SAMPLE_PNG_B64 },
      { mediaType: 'image/jpeg', dataBase64: SAMPLE_JPEG_B64 },
      { mediaType: 'image/webp', dataBase64: SAMPLE_WEBP_B64, name: 'shot.webp' },
    ]);
  });

  it('tracks rawImageCount for unsupported MIME types, malformed blocks, params.images, and oversized payloads', () => {
    expect(
      extractPromptPayload({
        prompt: [{ type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz48L3N2Zz4=' }],
      }),
    ).toEqual({ text: '', rawImageCount: 1 });

    expect(
      extractPromptPayload({
        prompt: [{ type: 'image', mimeType: 'image/heic', data: SAMPLE_PNG_B64 }],
      }),
    ).toEqual({ text: '', rawImageCount: 1 });

    expect(
      extractPromptPayload({
        prompt: [
          { type: 'text', text: 'Check this' },
          { type: 'image' },
        ],
        images: [{ mediaType: 'image/png' }],
      }),
    ).toEqual({ text: 'Check this', rawImageCount: 2 });

    const overSingle = Buffer.alloc(MAX_IMAGE_FILE_BYTES + 1, 1).toString('base64');
    expect(
      extractPromptPayload({
        prompt: [{ type: 'image', mimeType: 'image/png', data: overSingle }],
      }),
    ).toEqual({ text: '', rawImageCount: 1 });

    expect(
      extractPromptPayload({
        prompt: [
          { type: 'text', text: 'Fix this bug' },
          { type: 'image', mimeType: 'image/png', data: SAMPLE_PNG_B64 },
          { type: 'image', mimeType: 'image/png', data: overSingle },
        ],
      }),
    ).toEqual({ text: 'Fix this bug', rawImageCount: 2 });

    const chunkBytes = Math.floor(MAX_IMAGE_FILE_BYTES - 1024);
    const chunkB64 = Buffer.alloc(chunkBytes, 2).toString('base64');
    const countToExceedTotal = Math.floor(MAX_IMAGE_TOTAL_BYTES / chunkBytes) + 1;
    const overTotalBlocks = Array.from({ length: countToExceedTotal }, () => ({
      type: 'image',
      mimeType: 'image/png',
      data: chunkB64,
    }));
    expect(extractPromptPayload({ prompt: overTotalBlocks })).toEqual({
      text: '',
      rawImageCount: countToExceedTotal,
    });
  });
});

describe('OsmatAcpServer image forwarding', () => {
  it('handles image-only, empty-text + image, text + image turns and rejects empty input with -32602', async () => {
    const capturedTurns: Array<{ content: string; images?: WireImageAttachment[] }> = [];
    const server = new OsmatAcpServer(undefined, {
      streamTurn: async (req) => {
        const userMessages = req.messages.filter((m): m is WireUserMessage => m.role === 'user');
        const lastUser = userMessages.at(-1);
        capturedTurns.push({ content: lastUser?.content ?? '', images: lastUser?.images });
        req.onEvent?.({ type: 'text_delta', delta: 'ok' });
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'end_turn',
          text: 'ok',
          thinking: '',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: 'anthropic',
          ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });

    const [newLine] = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '.' } }),
    );
    const sessionId = (JSON.parse(newLine!) as { result: { sessionId: string } }).result.sessionId;

    // 1) Pure image-only prompt
    const imgOnlyLines = await server.handleRpcLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: {
          sessionId,
          prompt: [{ type: 'image', mimeType: 'image/png', data: SAMPLE_PNG_B64 }],
        },
      }),
    );
    expect(JSON.parse(imgOnlyLines.at(-1)!)).toMatchObject({
      id: 2,
      result: { stopReason: 'end_turn', sessionId },
    });
    expect(capturedTurns[0]).toEqual({
      content: DEFAULT_ACP_IMAGE_PROMPT,
      images: [{ mediaType: 'image/png', dataBase64: SAMPLE_PNG_B64 }],
    });

    // 2) Empty-text + image prompt
    const emptyTextImgLines = await server.handleRpcLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: {
          sessionId,
          prompt: [
            { type: 'text', text: '   ' },
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: SAMPLE_JPEG_B64 } },
          ],
        },
      }),
    );
    expect(JSON.parse(emptyTextImgLines.at(-1)!)).toMatchObject({
      id: 3,
      result: { stopReason: 'end_turn', sessionId },
    });
    expect(capturedTurns[1]).toEqual({
      content: DEFAULT_ACP_IMAGE_PROMPT,
      images: [{ mediaType: 'image/jpeg', dataBase64: SAMPLE_JPEG_B64 }],
    });

    // 3) Text + multiple image formats
    const textImgLines = await server.handleRpcLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'session/prompt',
        params: {
          sessionId,
          prompt: [
            { type: 'text', text: 'Explain this error' },
            { type: 'image', mimeType: 'image/png', data: SAMPLE_PNG_B64 },
            { mediaType: 'image/webp', dataBase64: SAMPLE_WEBP_B64, name: 'err.webp' },
          ],
        },
      }),
    );
    expect(JSON.parse(textImgLines.at(-1)!)).toMatchObject({
      id: 4,
      result: { stopReason: 'end_turn', sessionId },
    });
    expect(capturedTurns[2]).toEqual({
      content: 'Explain this error',
      images: [
        { mediaType: 'image/png', dataBase64: SAMPLE_PNG_B64 },
        { mediaType: 'image/webp', dataBase64: SAMPLE_WEBP_B64, name: 'err.webp' },
      ],
    });

    // 4) Empty prompt preserves empty-prompt -32602; invalid/mixed images return image validation -32602
    const [emptyRes] = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId, prompt: [] } }),
    );
    expect(JSON.parse(emptyRes!)).toMatchObject({
      id: 5,
      error: { code: -32602, message: 'Invalid params: non-empty prompt is required.' },
    });

    const [svgImgRes] = await server.handleRpcLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'session/prompt',
        params: {
          sessionId,
          prompt: [{ type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz4=' }],
        },
      }),
    );
    expect(JSON.parse(svgImgRes!)).toMatchObject({
      id: 6,
      error: { code: -32602, message: IMAGE_VALIDATION_ERROR },
    });

    const [heicImgRes] = await server.handleRpcLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'session/prompt',
        params: {
          sessionId,
          prompt: [{ type: 'image', mimeType: 'image/heic', data: SAMPLE_PNG_B64 }],
        },
      }),
    );
    expect(JSON.parse(heicImgRes!)).toMatchObject({
      id: 7,
      error: { code: -32602, message: IMAGE_VALIDATION_ERROR },
    });

    const overSingle = Buffer.alloc(MAX_IMAGE_FILE_BYTES + 1, 1).toString('base64');
    const [mixedOversizedRes] = await server.handleRpcLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 8,
        method: 'session/prompt',
        params: {
          sessionId,
          prompt: [
            { type: 'text', text: 'Fix this bug' },
            { type: 'image', mimeType: 'image/png', data: SAMPLE_PNG_B64 },
            { type: 'image', mimeType: 'image/png', data: overSingle },
          ],
        },
      }),
    );
    expect(JSON.parse(mixedOversizedRes!)).toMatchObject({
      id: 8,
      error: { code: -32602, message: IMAGE_VALIDATION_ERROR },
    });

    const [malformedImgRes] = await server.handleRpcLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: 'session/prompt',
        params: {
          sessionId,
          prompt: [
            { type: 'text', text: 'Fix this bug' },
            { type: 'image', mimeType: 'image/png' },
          ],
        },
      }),
    );
    expect(JSON.parse(malformedImgRes!)).toMatchObject({
      id: 9,
      error: { code: -32602, message: IMAGE_VALIDATION_ERROR },
    });
    expect(capturedTurns).toHaveLength(3);
  });

  it('routes omo-dag dag-explore to multimodal-looker for valid image prompts without visual keywords', async () => {
    const server = new OsmatAcpServer(undefined, {
      streamTurn: async (req) => {
        req.onEvent?.({ type: 'text_delta', delta: 'ok' });
        return {
          ok: true,
          protocolUsed: 'anthropic-messages',
          stopReason: 'end_turn',
          text: 'ok',
          thinking: '',
          toolCalls: [],
          resolvedModel: req.model.id,
          resolvedProvider: 'anthropic',
          ttftMs: 1,
          usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    });

    const [newLine] = await server.handleRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '.' } }),
    );
    const sessionId = (JSON.parse(newLine!) as { result: { sessionId: string } }).result.sessionId;

    const lines = await server.handleRpcLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: {
          sessionId,
          harnessMode: 'omo-dag',
          prompt: [
            { type: 'text', text: 'Fix this bug' },
            { type: 'image', mimeType: 'image/png', data: SAMPLE_PNG_B64 },
          ],
        },
      }),
    );
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({
      id: 2,
      result: { stopReason: 'end_turn', sessionId },
    });
    const session = (
      server as unknown as {
        sessions: Map<string, { entries: Array<{ dagSnapshot?: Array<{ id: string; category: string }> }> }>;
      }
    ).sessions.get(sessionId);
    const dagEntry = session?.entries.find((e) => Array.isArray(e.dagSnapshot));
    const exploreNode = dagEntry?.dagSnapshot?.find((n) => n.id === 'dag-explore');
    expect(exploreNode?.category).toBe('multimodal-looker');
  });
});

describe('ACP plugin bridge image forwarding', () => {
  it('forwards images on image-only, empty-text + image, and text + image turns and rejects empty input with -32602', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'osmat-bridge-images-'));
    const postedBodies: Array<{ prompt?: string; images?: WireImageAttachment[] }> = [];

    const mockHub = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/v1/runs/stream') {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            runId?: string;
            prompt?: string;
            images?: WireImageAttachment[];
          };
          postedBodies.push({ prompt: parsed.prompt, images: parsed.images });
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'X-Osmat-Run-Id': parsed.runId || 'run_img_1',
          });
          res.end('event: text_delta\ndata: {"delta":"bridge-img-ok"}\n\nevent: run_done\ndata: {"ok":true}\n\n');
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((r) => mockHub.listen(0, '127.0.0.1', r));
    const port = (mockHub.address() as AddressInfo).port;
    const scriptPath = join(tmpDir, 'bridge.mjs');
    await writeFile(scriptPath, buildOsmatAcpBridgeScript(SERVER_VERSION, tmpDir), 'utf8');

    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, OSMAT_LOCAL_HUB_URL: `http://127.0.0.1:${port}`, OSMAT_DATA_DIR: tmpDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const received: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    let buf = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const ln of lines) {
        if (!ln.trim()) continue;
        received.push(JSON.parse(ln) as Record<string, unknown>);
        while (waiters.length > 0) waiters.shift()!();
      }
    });

    const waitForId = async (targetId: number, timeoutMs = 4500) => {
      const deadline = Date.now() + timeoutMs;
      while (!received.some((m) => m.id === targetId)) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for bridge RPC id=${targetId}`);
        await new Promise<void>((r) => {
          const t = setTimeout(r, 30);
          waiters.push(() => { clearTimeout(t); r(); });
        });
      }
      return received.find((m) => m.id === targetId)!;
    };

    const send = (obj: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(obj)}\n`);

    try {
      // 1) Pure image-only turn
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/prompt',
        params: {
          sessionId: 'osmat_sess_img',
          prompt: [{ type: 'image', mimeType: 'image/png', data: SAMPLE_PNG_B64 }],
        },
      });
      const r1 = await waitForId(1);
      expect(r1.result).toMatchObject({ stopReason: 'end_turn', sessionId: 'osmat_sess_img' });
      expect(postedBodies[0]).toEqual({
        prompt: '',
        images: [{ mediaType: 'image/png', dataBase64: SAMPLE_PNG_B64 }],
      });

      // 2) Empty-text + image turn
      send({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/prompt',
        params: {
          sessionId: 'osmat_sess_img',
          prompt: [
            { type: 'text', text: '   ' },
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: SAMPLE_JPEG_B64 } },
          ],
        },
      });
      const r2 = await waitForId(2);
      expect(r2.result).toMatchObject({ stopReason: 'end_turn', sessionId: 'osmat_sess_img' });
      expect(postedBodies[1]).toEqual({
        prompt: '',
        images: [{ mediaType: 'image/jpeg', dataBase64: SAMPLE_JPEG_B64 }],
      });

      // 3) Text + multiple images
      send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: {
          sessionId: 'osmat_sess_img',
          prompt: [
            { type: 'text', text: 'Check these screenshots' },
            { type: 'image', mimeType: 'image/png', data: SAMPLE_PNG_B64 },
            { mediaType: 'image/webp', dataBase64: SAMPLE_WEBP_B64, name: 'cap.webp' },
          ],
        },
      });
      const r3 = await waitForId(3);
      expect(r3.result).toMatchObject({ stopReason: 'end_turn', sessionId: 'osmat_sess_img' });
      expect(postedBodies[2]).toEqual({
        prompt: 'Check these screenshots',
        images: [
          { mediaType: 'image/png', dataBase64: SAMPLE_PNG_B64 },
          { mediaType: 'image/webp', dataBase64: SAMPLE_WEBP_B64, name: 'cap.webp' },
        ],
      });

      // 4) Empty prompt preserves empty-prompt -32602; invalid/mixed images return image validation -32602 without calling hub
      send({
        jsonrpc: '2.0',
        id: 4,
        method: 'session/prompt',
        params: { sessionId: 'osmat_sess_img', prompt: '' },
      });
      const r4 = await waitForId(4);
      expect(r4.error).toMatchObject({ code: -32602, message: 'sessionId and prompt are required' });

      send({
        jsonrpc: '2.0',
        id: 5,
        method: 'session/prompt',
        params: {
          sessionId: 'osmat_sess_img',
          prompt: [{ type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz4=' }],
        },
      });
      const r5 = await waitForId(5);
      expect(r5.error).toMatchObject({ code: -32602, message: IMAGE_VALIDATION_ERROR });

      send({
        jsonrpc: '2.0',
        id: 6,
        method: 'session/prompt',
        params: {
          sessionId: 'osmat_sess_img',
          prompt: [{ type: 'image', mimeType: 'image/heic', data: SAMPLE_PNG_B64 }],
        },
      });
      const r6 = await waitForId(6);
      expect(r6.error).toMatchObject({ code: -32602, message: IMAGE_VALIDATION_ERROR });

      const overSingle = Buffer.alloc(MAX_IMAGE_FILE_BYTES + 1, 1).toString('base64');
      send({
        jsonrpc: '2.0',
        id: 7,
        method: 'session/prompt',
        params: {
          sessionId: 'osmat_sess_img',
          prompt: [
            { type: 'text', text: 'Fix this bug' },
            { type: 'image', mimeType: 'image/png', data: SAMPLE_PNG_B64 },
            { type: 'image', mimeType: 'image/png', data: overSingle },
          ],
        },
      });
      const r7 = await waitForId(7);
      expect(r7.error).toMatchObject({ code: -32602, message: IMAGE_VALIDATION_ERROR });

      send({
        jsonrpc: '2.0',
        id: 8,
        method: 'session/prompt',
        params: {
          sessionId: 'osmat_sess_img',
          prompt: [
            { type: 'text', text: 'Fix this bug' },
            { type: 'image' },
          ],
        },
      });
      const r8 = await waitForId(8);
      expect(r8.error).toMatchObject({ code: -32602, message: IMAGE_VALIDATION_ERROR });
      expect(postedBodies).toHaveLength(3);
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise<void>((r) => mockHub.close(() => r()));
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
