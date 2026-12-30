/**
 * Regression tests for Hub HTTP error classification & structured error forwarding
 * in the standalone Osmat ACP plugin bridge (`osmat-acp-plugin-bridge.ts`).
 * Author: Tanner
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildOsmatAcpBridgeScript } from '../src/osmat-acp-plugin-bridge.js';
import { runAcpBridgeSequence } from './acp-bridge-test-utils.js';

interface RpcResponse {
  jsonrpc: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

type MockHandler = (req: IncomingMessage, res: ServerResponse) => void;

const tempDirs: string[] = [];

function createBridgeEntry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-acp-err-cls-'));
  tempDirs.push(dir);
  const entryPath = join(dir, 'index.mjs');
  writeFileSync(entryPath, buildOsmatAcpBridgeScript('2.11.7', dir), 'utf8');
  return entryPath;
}

async function withMockHub<T>(handler: MockHandler, fn: (hubUrl: string) => Promise<T>): Promise<T> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function parseResponses(stdout: string): RpcResponse[] {
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RpcResponse);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ACP Bridge Hub error classification', () => {
  it('rejects empty, whitespace, missing, and bare osmat_ session IDs in session/load with -32602 without calling Hub', async () => {
    const entryPath = createBridgeEntry();
    const seenPaths: string[] = [];
    await withMockHub(
      (req, res) => {
        seenPaths.push(`${req.method ?? 'GET'} ${req.url ?? ''}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unexpected_call' }));
      },
      async (hubUrl) => {
        const stdout = await runAcpBridgeSequence(entryPath, hubUrl, [
          { method: 'session/load', params: {} },
          { method: 'session/load', params: { sessionId: '' } },
          { method: 'session/load', params: { sessionId: '   ' } },
          { method: 'session/load', params: { sessionId: 'osmat_' } },
          { method: 'session/load', params: { sessionId: '  osmat_  ' } },
          { method: 'session/load', params: { session_id: 'osmat_' } },
        ]);
        const responses = parseResponses(stdout);
        expect(responses).toHaveLength(6);
        for (const resp of responses) {
          expect(resp.error?.code).toBe(-32602);
          expect(resp.error?.message).toContain('sessionId');
        }
        expect(seenPaths).toEqual([]);
      },
    );
  });

  it('maps only HTTP 404 to -32004 in session/load and maps 401/403/503/non-JSON to -32000 with Hub error details', async () => {
    const entryPath = createBridgeEntry();
    await withMockHub(
      (req, res) => {
        const url = req.url ?? '';
        if (url === '/v1/sessions/missing?branch=active') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'not_found', message: 'Session "missing" not found.' }));
          return;
        }
        if (url === '/v1/sessions/unauth?branch=active') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: false,
              error: 'unauthorized',
              code: 'API_TOKEN_REQUIRED',
              message: 'Valid Authorization Bearer or X-Osmat-Token header is required.',
            }),
          );
          return;
        }
        if (url === '/v1/sessions/forbidden?branch=active') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'forbidden', code: 'READONLY_MODE', message: 'Forbidden by policy' }));
          return;
        }
        if (url === '/v1/sessions/unavailable_json?branch=active') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'service_unavailable', message: 'Hub store warming up' }));
          return;
        }
        if (url === '/v1/sessions/unavailable_html?branch=active') {
          res.writeHead(503, { 'Content-Type': 'text/html' });
          res.end('<html><body>503 Service Unavailable</body></html>');
          return;
        }
        if (url === '/v1/sessions/unavailable_empty?branch=active') {
          res.writeHead(503);
          res.end();
          return;
        }
        if (url === '/v1/sessions/ok_sess?branch=active') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, session: { sessionId: 'ok_sess', workspacePath: '/tmp/ws', modelId: 'gpt-5' } }));
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (hubUrl) => {
        const stdout = await runAcpBridgeSequence(entryPath, hubUrl, [
          { method: 'session/load', params: { sessionId: 'osmat_missing' } },
          { method: 'session/load', params: { sessionId: 'osmat_unauth' } },
          { method: 'session/load', params: { sessionId: 'osmat_forbidden' } },
          { method: 'session/load', params: { sessionId: 'osmat_unavailable_json' } },
          { method: 'session/load', params: { sessionId: 'osmat_unavailable_html' } },
          { method: 'session/load', params: { sessionId: 'osmat_unavailable_empty' } },
          { method: 'session/load', params: { sessionId: 'osmat_ok_sess' } },
        ]);
        const [r404, r401, r403, r503Json, r503Html, r503Empty, rOk] = parseResponses(stdout);

        expect(r404?.error).toEqual({ code: -32004, message: 'Session not found: missing' });
        expect(r401?.error?.code).toBe(-32000);
        expect(r401?.error?.message).toBe(
          'API_TOKEN_REQUIRED: Valid Authorization Bearer or X-Osmat-Token header is required. (HTTP 401)',
        );
        expect(r403?.error?.code).toBe(-32000);
        expect(r403?.error?.message).toBe('READONLY_MODE: Forbidden by policy (HTTP 403)');
        expect(r503Json?.error?.code).toBe(-32000);
        expect(r503Json?.error?.message).toBe('Hub store warming up (HTTP 503)');
        expect(r503Html?.error?.code).toBe(-32000);
        expect(r503Html?.error?.message).toBe('Failed to load Osmat session (HTTP 503)');
        expect(r503Empty?.error?.code).toBe(-32000);
        expect(r503Empty?.error?.message).toBe('Failed to load Osmat session (HTTP 503)');
        expect(rOk?.result).toEqual({
          sessionId: 'osmat_ok_sess',
          cwd: '/tmp/ws',
          title: '',
          model: 'gpt-5',
          modelId: 'gpt-5',
          cancelled: false,
          items: [],
        });
      },
    );
  });

  it('forwards structured Hub errors and non-JSON fallbacks in session/new', async () => {
    const entryPath = createBridgeEntry();
    const responsesQueue: Array<{ status: number; contentType?: string; body: string }> = [
      {
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: 'unauthorized',
          code: 'API_TOKEN_REQUIRED',
          message: 'Valid Authorization Bearer or X-Osmat-Token header is required.',
        }),
      },
      {
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: 'forbidden' }),
      },
      {
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, code: 'HUB_OVERLOADED', message: 'Too many sessions' }),
      },
      {
        status: 503,
        contentType: 'text/plain',
        body: 'upstream unavailable',
      },
      {
        status: 502,
        body: '',
      },
    ];
    let callIdx = 0;

    await withMockHub(
      (req, res) => {
        if (req.method === 'POST' && req.url === '/v1/sessions') {
          const next = responsesQueue[callIdx++]!;
          res.writeHead(next.status, next.contentType ? { 'Content-Type': next.contentType } : undefined);
          res.end(next.body);
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (hubUrl) => {
        const stdout = await runAcpBridgeSequence(
          entryPath,
          hubUrl,
          responsesQueue.map(() => ({ method: 'session/new', params: {} })),
        );
        const [r401, r403, r503Json, r503Text, r502Empty] = parseResponses(stdout);

        expect(r401?.error).toEqual({
          code: -32000,
          message: 'API_TOKEN_REQUIRED: Valid Authorization Bearer or X-Osmat-Token header is required. (HTTP 401)',
        });
        expect(r403?.error).toEqual({ code: -32000, message: 'forbidden (HTTP 403)' });
        expect(r503Json?.error).toEqual({ code: -32000, message: 'HUB_OVERLOADED: Too many sessions (HTTP 503)' });
        expect(r503Text?.error).toEqual({ code: -32000, message: 'Failed to create Osmat session (HTTP 503)' });
        expect(r502Empty?.error).toEqual({ code: -32000, message: 'Failed to create Osmat session (HTTP 502)' });
      },
    );
  });

  it('forwards structured Hub errors and non-JSON fallbacks in session/prompt', async () => {
    const entryPath = createBridgeEntry();
    const responsesQueue: Array<{ status: number; contentType?: string; body: string }> = [
      {
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: 'unauthorized',
          code: 'API_TOKEN_REQUIRED',
          message: 'Valid Authorization Bearer or X-Osmat-Token header is required.',
        }),
      },
      {
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, code: 'FORBIDDEN', message: 'Workspace write denied' }),
      },
      {
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, code: 'MODEL_UNAVAILABLE' }),
      },
      {
        status: 503,
        contentType: 'text/plain',
        body: 'bad gateway html',
      },
      {
        status: 503,
        body: '',
      },
    ];
    let callIdx = 0;

    await withMockHub(
      (req, res) => {
        if (req.method === 'POST' && req.url === '/v1/runs/stream') {
          const next = responsesQueue[callIdx++]!;
          res.writeHead(next.status, next.contentType ? { 'Content-Type': next.contentType } : undefined);
          res.end(next.body);
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (hubUrl) => {
        const stdout = await runAcpBridgeSequence(
          entryPath,
          hubUrl,
          responsesQueue.map((_, i) => ({
            method: 'session/prompt',
            params: { sessionId: `osmat_s${i}`, prompt: 'ping' },
          })),
        );
        const [r401, r403, r503CodeOnly, r503Text, r503Empty] = parseResponses(stdout);

        expect(r401?.error).toEqual({
          code: -32000,
          message: 'API_TOKEN_REQUIRED: Valid Authorization Bearer or X-Osmat-Token header is required. (HTTP 401)',
        });
        expect(r403?.error).toEqual({ code: -32000, message: 'FORBIDDEN: Workspace write denied (HTTP 403)' });
        expect(r503CodeOnly?.error).toEqual({ code: -32000, message: 'MODEL_UNAVAILABLE (HTTP 503)' });
        expect(r503Text?.error).toEqual({ code: -32000, message: 'Osmat stream failed (HTTP 503)' });
        expect(r503Empty?.error).toEqual({ code: -32000, message: 'Osmat stream failed (HTTP 503)' });
      },
    );
  });
});
