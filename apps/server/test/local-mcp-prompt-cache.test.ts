import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { WireTurnRequest, WireTurnResult } from '@osmat/protocol';
import { createOsmatServer } from '../src/index.js';
import { disposeLocalMcpPool } from '../src/mcp-client.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  disposeLocalMcpPool();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  delete process.env.OSMAT_MCP_CONFIG;
  delete process.env.OSMAT_HOME;
});

describe('Local MCP prompt cache invalidation', () => {
  it('invalidates live and preview prompt caches on PUT /v1/mcp/local/config and POST /v1/mcp/local/reconnect across isolated homes and projects', async () => {
    const homeA = makeTempDir('osmat-mcp-cache-home-a-');
    const homeB = makeTempDir('osmat-mcp-cache-home-b-');
    const projA = makeTempDir('osmat-mcp-cache-proj-a-');
    const projB = makeTempDir('osmat-mcp-cache-proj-b-');
    mkdirSync(join(projA, '.Osmat'), { recursive: true });
    mkdirSync(join(projB, '.Osmat'), { recursive: true });

    const mcpSrv = createServer((req, res) => {
      if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { id?: number; method?: string };
        if (body.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
        const isInit = body.method === 'initialize';
        const headers: Record<string, string> = isInit
          ? { 'content-type': 'application/json', 'mcp-session-id': 'mcp-cache-sid' }
          : { 'content-type': 'application/json' };
        const result = isInit
          ? { protocolVersion: '2025-03-26', capabilities: { tools: {} } }
          : { tools: [{ name: 'ping_cache', description: 'Ping' }] };
        res.writeHead(200, headers);
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
      });
    });
    await new Promise<void>((r) => mcpSrv.listen(0, '127.0.0.1', r));
    const mcpAddr = mcpSrv.address();
    const mcpUrl = `http://127.0.0.1:${typeof mcpAddr === 'object' && mcpAddr ? mcpAddr.port : 0}/mcp`;

    writeFileSync(join(homeA, 'mcp.json'), JSON.stringify({ mcpServers: { alphaSrv: { url: mcpUrl } } }), 'utf8');
    writeFileSync(join(homeB, 'mcp.json'), JSON.stringify({ mcpServers: { otherHomeSrv: { url: mcpUrl } } }), 'utf8');

    const noopStream = async (req: WireTurnRequest): Promise<WireTurnResult> => ({
      ok: true, protocolUsed: 'openai-responses', stopReason: 'end_turn',
      text: 'ok', thinking: '', toolCalls: [],
      resolvedModel: req.model.id, resolvedProvider: req.model.provider, ttftMs: 1,
      usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    const srvA = createOsmatServer({ port: 0, workspaceDir: projA, dataDir: homeA, skipAdbProbe: true, streamTurnOverride: noopStream });
    const srvB = createOsmatServer({ port: 0, workspaceDir: projB, dataDir: homeB, skipAdbProbe: true, streamTurnOverride: noopStream });
    const [{ url: urlA }, { url: urlB }] = await Promise.all([srvA.start(0, '127.0.0.1'), srvB.start(0, '127.0.0.1')]);
    try {
      const createSess = async (base: string, ws: string) =>
        ((await (await fetch(`${base}/v1/sessions`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'MCP Cache', workspacePath: ws, modelId: 'gpt-5.4', harnessMode: 'pi-sovereign' }),
        })).json()) as { session: { sessionId: string } }).session.sessionId;
      const [liveSidA, previewSidA, sidB] = await Promise.all([
        createSess(urlA, projA), createSess(urlA, projA), createSess(urlB, projB),
      ]);

      const compile = (base: string, sid: string, ws: string) =>
        fetch(`${base}/v1/prompt/compile`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: sid, workspacePath: ws, modelId: 'gpt-5.4', harnessMode: 'pi-sovereign', tiered: false }),
        }).then((r) => r.json() as Promise<{ ok: boolean; fromCache: boolean; prompt: { configurationHash?: string; registeredTools?: Array<{ name: string; description: string }> } }>);

      // Prime live cache on liveSidA via /v1/runs/stream, and isolated preview cache on previewSidA + sidB
      await (await fetch(`${urlA}/v1/runs/stream`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: liveSidA, prompt: 'ping', workspacePath: projA, modelId: 'gpt-5.4', harnessMode: 'pi-sovereign', disableApprovals: true }),
      })).text();
      expect((await compile(urlA, previewSidA, projA)).fromCache).toBe(false);
      expect((await compile(urlA, previewSidA, projA)).fromCache).toBe(true);
      expect((await compile(urlB, sidB, projB)).fromCache).toBe(false);
      expect((await compile(urlB, sidB, projB)).fromCache).toBe(true);

      // Invalid JSON PUT does not invalidate caches
      const badPut = await fetch(`${urlA}/v1/mcp/local/config`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'workspace', workspacePath: projA, content: '{invalid' }),
      });
      expect(badPut.status).toBe(400);
      expect((await compile(urlA, previewSidA, projA)).fromCache).toBe(true);

      // PUT /v1/mcp/local/config adds workspace server -> invalidates both live and preview caches on srvA, leaves srvB cached
      const putAdd = await fetch(`${urlA}/v1/mcp/local/config`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'workspace', workspacePath: projA, content: JSON.stringify({ mcpServers: { betaSrv: { url: mcpUrl } } }) }),
      });
      expect(putAdd.status).toBe(200);
      const afterAddPreview = await compile(urlA, previewSidA, projA);
      const afterAddLive = await compile(urlA, liveSidA, projA);
      expect(afterAddPreview.fromCache).toBe(false);
      expect(afterAddLive.fromCache).toBe(false);
      expect(afterAddPreview.prompt.registeredTools?.find((t) => t.name === 'local_mcp')?.description).not.toContain('betaSrv');
      expect((await compile(urlB, sidB, projB)).fromCache).toBe(true);

      // Explicit POST /v1/mcp/local/trust approves workspace config -> invalidates cache and exposes betaSrv
      const trustRes = await fetch(`${urlA}/v1/mcp/local/trust`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ approved: true, workspacePath: projA }),
      });
      expect(trustRes.status).toBe(200);
      const afterTrustPreview = await compile(urlA, previewSidA, projA);
      expect(afterTrustPreview.fromCache).toBe(false);
      expect(afterTrustPreview.prompt.registeredTools?.find((t) => t.name === 'local_mcp')?.description).toContain('betaSrv');
      expect((await compile(urlB, sidB, projB)).fromCache).toBe(true);

      // Re-prime preview cache, then POST /v1/mcp/local/reconnect invalidates it
      expect((await compile(urlA, previewSidA, projA)).fromCache).toBe(true);
      const reconn = await fetch(`${urlA}/v1/mcp/local/reconnect`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ server: 'betaSrv', workspacePath: projA }),
      });
      expect(reconn.status).toBe(200);
      expect((await compile(urlA, previewSidA, projA)).fromCache).toBe(false);
    } finally {
      await Promise.all([srvA.shutdown(), srvB.shutdown()]);
      try { mcpSrv.close(); } catch { /* already closed */ }
    }
  });

  it('invalidates default tiered POST /v1/prompt/compile cache when mcp.json changes externally on disk', async () => {
    const homeDir = makeTempDir('osmat-mcp-tiered-home-');
    const projDir = makeTempDir('osmat-mcp-tiered-proj-');
    mkdirSync(join(projDir, '.Osmat'), { recursive: true });
    const mcpUrl = 'http://127.0.0.1:1/mcp';
    const mcpPath = join(homeDir, 'mcp.json');
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { alphaSrv: { url: mcpUrl } } }), 'utf8');

    const noopStream = async (req: WireTurnRequest): Promise<WireTurnResult> => ({
      ok: true, protocolUsed: 'openai-responses', stopReason: 'end_turn',
      text: 'ok', thinking: '', toolCalls: [],
      resolvedModel: req.model.id, resolvedProvider: req.model.provider, ttftMs: 1,
      usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
    const srv = createOsmatServer({ port: 0, workspaceDir: projDir, dataDir: homeDir, skipAdbProbe: true, streamTurnOverride: noopStream });
    const { url } = await srv.start(0, '127.0.0.1');
    try {
      const createSess = async () =>
        ((await (await fetch(`${url}/v1/sessions`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Tiered MCP Cache', workspacePath: projDir, modelId: 'gpt-5.4', harnessMode: 'pi-sovereign' }),
        })).json()) as { session: { sessionId: string } }).session.sessionId;
      const [previewSid, liveSid] = await Promise.all([createSess(), createSess()]);

      const compileTiered = (sid: string) =>
        fetch(`${url}/v1/prompt/compile`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: sid, workspacePath: projDir, modelId: 'gpt-5.4', harnessMode: 'pi-sovereign' }),
        }).then((r) => r.json() as Promise<{
          ok: boolean;
          fromCache: boolean;
          prompt: {
            configurationHash?: string;
            activeToolNames: string[];
            deferredToolNames?: string[];
            registeredTools?: Array<{ name: string; description: string }>;
          };
        }>);

      // Prime cold preview cache in default tiered mode (local_mcp is deferred, not active)
      const p1 = await compileTiered(previewSid);
      expect(p1.fromCache).toBe(false);
      expect(p1.prompt.activeToolNames).not.toContain('local_mcp');
      expect(p1.prompt.deferredToolNames).toContain('local_mcp');
      expect(p1.prompt.registeredTools?.find((t) => t.name === 'local_mcp')?.description).toContain('alphaSrv');

      const p2 = await compileTiered(previewSid);
      expect(p2.fromCache).toBe(true);
      expect(p2.prompt.configurationHash).toBe(p1.prompt.configurationHash);

      // Prime live session cache via /v1/runs/stream, then verify preview hits live cache cleanly
      await (await fetch(`${url}/v1/runs/stream`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: liveSid, prompt: 'ping', workspacePath: projDir, modelId: 'gpt-5.4', harnessMode: 'pi-sovereign', disableApprovals: true }),
      })).text();
      const liveHit = await compileTiered(liveSid);
      expect(liveHit.fromCache).toBe(true);
      expect(liveHit.prompt.registeredTools?.find((t) => t.name === 'local_mcp')?.description).toContain('alphaSrv');

      // Externally edit .Osmat/mcp.json on disk without calling PUT /v1/mcp/local/config
      writeFileSync(mcpPath, JSON.stringify({ mcpServers: { alphaSrv: { url: mcpUrl }, gammaSrv: { url: mcpUrl } } }), 'utf8');

      const afterPreview = await compileTiered(previewSid);
      expect(afterPreview.fromCache).toBe(false);
      expect(afterPreview.prompt.configurationHash).not.toBe(p1.prompt.configurationHash);
      expect(afterPreview.prompt.registeredTools?.find((t) => t.name === 'local_mcp')?.description).toContain('gammaSrv');

      const afterLive = await compileTiered(liveSid);
      expect(afterLive.fromCache).toBe(false);
      expect(afterLive.prompt.configurationHash).not.toBe(liveHit.prompt.configurationHash);
      expect(afterLive.prompt.registeredTools?.find((t) => t.name === 'local_mcp')?.description).toContain('gammaSrv');
    } finally {
      await srv.shutdown();
    }
  });
});
