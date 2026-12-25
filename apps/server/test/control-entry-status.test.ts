import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { parseControlStatusReply, type ControlProbeResult } from '../src/control-entry.js';
import { handleOsmatM2Route, type OsmatM2RouteOptions } from '../src/routes-m2.js';
import type { OsmatHubStore } from '../src/store.js';

async function invokeControlStatusRoute(options: {
  probeControl: () => Promise<ControlProbeResult>;
  codexControlStatus: () => Promise<{ state: string; shared?: boolean; tools?: string[] }>;
  query?: string;
}) {
  const routeOptions: OsmatM2RouteOptions = {
    desktopBridge: {} as OsmatM2RouteOptions['desktopBridge'],
    workspace: {} as OsmatM2RouteOptions['workspace'],
    localRunnerDirect: {
      codexControlStatus: async () => options.codexControlStatus(),
    },
    probeControl: options.probeControl,
  };
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    void handleOsmatM2Route(req, res, reqUrl, {} as OsmatHubStore, routeOptions);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral port');
  }
  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/v1/desktop/control-status${options.query ?? ''}`,
      { method: 'POST' },
    );
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  } finally {
    server.close();
    await once(server, 'close');
  }
}

describe('parseControlStatusReply', () => {
  it('marks partial readiness when desktop is locked and isolated browser is ready', () => {
    const desktop = { ok: false, state: 'locked', error: 'Windows 桌面已锁定，请解锁后重试。' };
    const browser = { ok: true, state: 'ready', executable: 'chrome.exe' };
    const parsed = parseControlStatusReply({
      ok: true,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ desktop, browser }) }],
        isError: false,
      },
    });
    expect(parsed).toEqual({
      ok: true,
      desktopOk: false,
      browserOk: true,
      partial: true,
      desktop,
      browser,
    });
    expect(parsed.error).toBeUndefined();
  });

  it('marks partial readiness when desktop is ready and browser is unavailable', () => {
    const desktop = { ok: true, state: 'ready', windowCount: 4 };
    const browser = { ok: false, state: 'unavailable', error: '未找到受支持的浏览器。' };
    const parsed = parseControlStatusReply({
      ok: true,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ desktop, browser }) }],
        isError: false,
      },
    });
    expect(parsed).toEqual({
      ok: true,
      desktopOk: true,
      browserOk: false,
      partial: true,
      desktop,
      browser,
    });
    expect(parsed.error).toBeUndefined();
  });

  it('returns partial: false when both components are ready or both are unavailable', () => {
    const readyDesktop = { ok: true, state: 'ready', windowCount: 2 };
    const readyBrowser = { ok: true, state: 'ready' };
    expect(parseControlStatusReply({
      ok: true,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ desktop: readyDesktop, browser: readyBrowser }) }],
        isError: false,
      },
    })).toEqual({
      ok: true,
      desktopOk: true,
      browserOk: true,
      partial: false,
      desktop: readyDesktop,
      browser: readyBrowser,
    });

    const lockedDesktop = { ok: false, state: 'locked', error: '桌面已锁定' };
    const missingBrowser = { ok: false, state: 'unavailable', error: '未找到浏览器' };
    const bothDown = parseControlStatusReply({
      ok: true,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ desktop: lockedDesktop, browser: missingBrowser }) }],
        isError: false,
      },
    });
    expect(bothDown).toEqual({
      ok: false,
      desktopOk: false,
      browserOk: false,
      partial: false,
      desktop: lockedDesktop,
      browser: missingBrowser,
    });
    expect(bothDown.error).toBeUndefined();
  });

  it('handles MCP isError plain-text and JSON error payloads without throwing SyntaxError', () => {
    const plainTextError = parseControlStatusReply({
      ok: true,
      result: {
        content: [{ type: 'text', text: 'Unknown tool' }],
        isError: true,
      },
    });
    expect(plainTextError).toEqual({ ok: false, error: 'Unknown tool' });

    const jsonError = parseControlStatusReply({
      ok: true,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'Browser probe crashed', retry: 'control_status' }) }],
        isError: true,
      },
    });
    expect(jsonError).toEqual({ ok: false, error: 'Browser probe crashed' });

    const emptyIsError = parseControlStatusReply({
      ok: true,
      result: { content: [], isError: true },
    });
    expect(emptyIsError.ok).toBe(false);
    expect(emptyIsError.error).toBeTruthy();
  });

  it('returns structured diagnostic errors for malformed JSON and non-object payloads without throwing', () => {
    const malformed = parseControlStatusReply({
      ok: true,
      result: {
        content: [{ type: 'text', text: '{not-valid-json' }],
        isError: false,
      },
    });
    expect(malformed.ok).toBe(false);
    expect(malformed.error).toContain('JSON');

    for (const raw of ['null', '[]', '42', '"hello"']) {
      const nonObject = parseControlStatusReply({
        ok: true,
        result: {
          content: [{ type: 'text', text: raw }],
          isError: false,
        },
      });
      expect(nonObject.ok).toBe(false);
      expect(nonObject.error).toBeTruthy();
    }

    const transportFailure = parseControlStatusReply({
      ok: false,
      error: 'MCP stdio exited with code 1',
    });
    expect(transportFailure).toEqual({ ok: false, error: 'MCP stdio exited with code 1' });
  });
});

describe('POST /v1/desktop/control-status', () => {
  it('returns HTTP 200 with partial: true when desktop is locked, browser is ready, and session is ready', async () => {
    const desktop = { ok: false, state: 'locked', error: 'Windows 桌面已锁定' };
    const browser = { ok: true, state: 'ready' };
    const { status, body } = await invokeControlStatusRoute({
      probeControl: async () => parseControlStatusReply({
        ok: true,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ desktop, browser }) }],
          isError: false,
        },
      }),
      codexControlStatus: async () => ({ state: 'ready', tools: ['browser', 'desktop_inspect'] }),
    });
    expect(status).toBe(200);
    expect(body).toEqual({
      ok: true,
      componentsOk: true,
      desktopOk: false,
      browserOk: true,
      partial: true,
      desktop,
      browser,
      session: { state: 'ready', tools: ['browser', 'desktop_inspect'] },
    });
    expect(body.error).toBeUndefined();
  });

  it('returns HTTP 200 with partial: false when both components and session are ready', async () => {
    const desktop = { ok: true, state: 'ready', windowCount: 3 };
    const browser = { ok: true, state: 'ready' };
    const { status, body } = await invokeControlStatusRoute({
      probeControl: async () => ({
        ok: true,
        desktopOk: true,
        browserOk: true,
        partial: false,
        desktop,
        browser,
      }),
      codexControlStatus: async () => ({ state: 'ready', shared: true }),
    });
    expect(status).toBe(200);
    expect(body).toEqual({
      ok: true,
      componentsOk: true,
      desktopOk: true,
      browserOk: true,
      partial: false,
      desktop,
      browser,
      session: { state: 'ready', shared: true },
    });
  });

  it('returns HTTP 503 with ok: false and preserves both component error objects when both are unavailable', async () => {
    const desktop = { ok: false, state: 'locked', error: '桌面已锁定' };
    const browser = { ok: false, state: 'unavailable', error: '未找到可用浏览器' };
    const { status, body } = await invokeControlStatusRoute({
      probeControl: async () => ({
        ok: false,
        desktopOk: false,
        browserOk: false,
        partial: false,
        desktop,
        browser,
      }),
      codexControlStatus: async () => ({ state: 'ready' }),
    });
    expect(status).toBe(503);
    expect(body).toEqual({
      ok: false,
      componentsOk: false,
      desktopOk: false,
      browserOk: false,
      partial: false,
      desktop,
      browser,
      session: { state: 'ready' },
    });
    expect(body.error).toBeUndefined();
  });

  it('returns HTTP 503 with ok: false when session is not ready even if components are ready', async () => {
    const desktop = { ok: false, state: 'locked', error: '桌面已锁定' };
    const browser = { ok: true, state: 'ready' };
    const { status, body } = await invokeControlStatusRoute({
      probeControl: async () => ({
        ok: true,
        desktopOk: false,
        browserOk: true,
        partial: true,
        desktop,
        browser,
      }),
      codexControlStatus: async () => ({ state: 'unavailable' }),
    });
    expect(status).toBe(503);
    expect(body).toEqual({
      ok: false,
      componentsOk: true,
      desktopOk: false,
      browserOk: true,
      partial: true,
      desktop,
      browser,
      session: { state: 'unavailable' },
    });
  });

  it('returns HTTP 503 with structured error on MCP isError replies without generic catch masking', async () => {
    const { status, body } = await invokeControlStatusRoute({
      probeControl: async () => parseControlStatusReply({
        ok: true,
        result: {
          content: [{ type: 'text', text: 'Unknown tool' }],
          isError: true,
        },
      }),
      codexControlStatus: async () => ({ state: 'ready' }),
    });
    expect(status).toBe(503);
    expect(body).toEqual({
      ok: false,
      componentsOk: false,
      error: 'Unknown tool',
      session: { state: 'ready' },
    });
  });
});
