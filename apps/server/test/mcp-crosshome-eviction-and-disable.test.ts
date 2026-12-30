import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveLocalMcpConfigAndReload, trustWorkspaceLocalMcpConfig } from '../src/local-mcp-management.js';
import {
  buildLocalMcpToolsRuntime,
  disposeLocalMcpPool,
  getLocalMcpPoolStats,
  loadLocalMcpServers,
  releaseMcpPoolOwner,
} from '../src/mcp-client.js';
import { approveProjectMcpConfig, isProjectMcpApproved, revokeProjectMcpConfig } from '../src/mcp-trust.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function extractPid(content: string): number {
  const pid = (JSON.parse(content) as { pid?: unknown }).pid;
  expect(typeof pid).toBe('number');
  expect(pid as number).toBeGreaterThan(0);
  return pid as number;
}

function writeTestStdioServer(dir: string): string {
  const scriptPath = join(dir, 'mcp-stdio-probe.mjs');
  writeFileSync(
    scriptPath,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'probe', description: 'Return server PID' }] } }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid }) }] } }) + '\\n');
  }
});
`,
    'utf8',
  );
  return scriptPath;
}

async function startHttpMcpServer(): Promise<{
  url: string;
  deletedSessions: string[];
  initializeCount: () => number;
  close: () => Promise<void>;
}> {
  const deletedSessions: string[] = [];
  let sessionSeq = 0;

  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : undefined;
    if (req.method === 'DELETE') {
      if (sid) deletedSessions.push(sid);
      res.writeHead(204);
      res.end();
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { id?: number; method?: string };
      if (body.method === 'initialize') {
        const nextSid = `crosshome-sid-${++sessionSeq}`;
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': nextSid });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping', description: 'Ping' }] } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: sid ?? 'ok' }] } }));
    });
  });

  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind HTTP MCP test server');
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    deletedSessions,
    initializeCount: () => sessionSeq,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

afterEach(async () => {
  await disposeLocalMcpPool();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  delete process.env.OSMAT_MCP_CONFIG;
  delete process.env.OSMAT_HOME;
});

describe('Cross-home MCP pool scope reconciliation & workspace hash tracking', () => {
  it('keeps sibling home stdio PID and HTTP session alive on mid-run workspace trust revocation', async () => {
    const root = makeTempDir('osmat-mcp-crosshome-revoke-');
    const homeA = join(root, 'home-a');
    const homeB = join(root, 'home-b');
    const projA = join(root, 'proj-a');
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    mkdirSync(join(projA, '.Osmat'), { recursive: true });
    const script = writeTestStdioServer(root);
    const srv = await startHttpMcpServer();

    try {
      writeFileSync(
        join(projA, '.Osmat', 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            wsStdio: { command: process.execPath, args: [script, 'shared'] },
            wsHttp: { url: srv.url },
          },
        }),
        'utf8',
      );
      expect(approveProjectMcpConfig(projA, homeA).ok).toBe(true);
      expect(approveProjectMcpConfig(projA, homeB).ok).toBe(true);

      const rtA = buildLocalMcpToolsRuntime({ osmatHomeDir: homeA, workspaceRoot: projA, ownerId: 'owner-a' })!;
      const rtB = buildLocalMcpToolsRuntime({ osmatHomeDir: homeB, workspaceRoot: projA, ownerId: 'owner-b' })!;

      const aStdio = await rtA.execute({ name: 'local_mcp', input: { server: 'wsStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
      const aHttp = await rtA.execute({ name: 'local_mcp', input: { server: 'wsHttp', action: 'call_tool', tool: 'ping', arguments: {} } });
      const bStdioBefore = await rtB.execute({ name: 'local_mcp', input: { server: 'wsStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
      const bHttpBefore = await rtB.execute({ name: 'local_mcp', input: { server: 'wsHttp', action: 'call_tool', tool: 'ping', arguments: {} } });

      expect(aStdio?.ok && aHttp?.ok && bStdioBefore?.ok && bHttpBefore?.ok).toBe(true);
      const pidBefore = extractPid(bStdioBefore!.content);
      expect(extractPid(aStdio!.content)).toBe(pidBefore);
      expect(bHttpBefore!.content).toBe(aHttp!.content);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 1, httpCount: 1 });
      expect(srv.initializeCount()).toBe(1);

      // Revoke trust ONLY in homeA directly (no reload yet), then invoke mid-run calls from homeA.
      expect(revokeProjectMcpConfig(projA, homeA)).toBe(true);
      expect(isProjectMcpApproved(projA, homeB)).toBe(true);

      const rejectedStdio = await rtA.execute({ name: 'local_mcp', input: { server: 'wsStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
      const rejectedHttp = await rtA.execute({ name: 'local_mcp', input: { server: 'wsHttp', action: 'call_tool', tool: 'ping', arguments: {} } });
      expect(rejectedStdio?.ok).toBe(false);
      expect(rejectedHttp?.ok).toBe(false);
      expect(JSON.parse(rejectedStdio!.content)).toMatchObject({ ok: false, server: 'wsStdio', code: 'workspace_mcp_unapproved' });
      expect(JSON.parse(rejectedHttp!.content)).toMatchObject({ ok: false, server: 'wsHttp', code: 'workspace_mcp_unapproved' });

      // Sibling homeB must remain completely uninterrupted (same PID, zero HTTP DELETEs).
      expect(srv.deletedSessions.length).toBe(0);
      expect(isPidAlive(pidBefore)).toBe(true);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 1, httpCount: 1 });

      const bStdioAfter = await rtB.execute({ name: 'local_mcp', input: { server: 'wsStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
      const bHttpAfter = await rtB.execute({ name: 'local_mcp', input: { server: 'wsHttp', action: 'call_tool', tool: 'ping', arguments: {} } });
      expect(bStdioAfter?.ok && bHttpAfter?.ok).toBe(true);
      expect(extractPid(bStdioAfter!.content)).toBe(pidBefore);
      expect(bHttpAfter!.content).toBe(bHttpBefore!.content);
      expect(srv.initializeCount()).toBe(1);

      // Once homeB also revokes trust, both pooled connections are evicted cleanly.
      const revokeB = await trustWorkspaceLocalMcpConfig(false, { osmatHomeDir: homeB, workspaceRoot: projA });
      expect(revokeB.ok).toBe(true);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 0 });
      await expect.poll(() => srv.deletedSessions, { timeout: 2000 }).toEqual(['crosshome-sid-1']);
      await expect.poll(() => isPidAlive(pidBefore), { timeout: 2000 }).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('keeps sibling home stdio PID and HTTP session alive on mid-run home-level server disable', async () => {
    const root = makeTempDir('osmat-mcp-crosshome-home-disable-');
    const homeA = join(root, 'home-a');
    const homeB = join(root, 'home-b');
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    const script = writeTestStdioServer(root);
    const srv = await startHttpMcpServer();

    try {
      const sharedConfig = JSON.stringify({
        mcpServers: {
          sharedStdio: { command: process.execPath, args: [script, 'home'] },
          sharedHttp: { url: srv.url },
        },
      });
      writeFileSync(join(homeA, 'mcp.json'), sharedConfig, 'utf8');
      writeFileSync(join(homeB, 'mcp.json'), sharedConfig, 'utf8');

      const rtA = buildLocalMcpToolsRuntime({ osmatHomeDir: homeA, ownerId: 'home-owner-a' })!;
      const rtB = buildLocalMcpToolsRuntime({ osmatHomeDir: homeB, ownerId: 'home-owner-b' })!;

      const aStdio = await rtA.execute({ name: 'local_mcp', input: { server: 'sharedStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
      const aHttp = await rtA.execute({ name: 'local_mcp', input: { server: 'sharedHttp', action: 'call_tool', tool: 'ping', arguments: {} } });
      const bStdioBefore = await rtB.execute({ name: 'local_mcp', input: { server: 'sharedStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
      const bHttpBefore = await rtB.execute({ name: 'local_mcp', input: { server: 'sharedHttp', action: 'call_tool', tool: 'ping', arguments: {} } });
      expect(aStdio?.ok && aHttp?.ok && bStdioBefore?.ok && bHttpBefore?.ok).toBe(true);
      const pidBefore = extractPid(bStdioBefore!.content);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 1, httpCount: 1 });

      // Disable both servers in homeA/mcp.json only.
      writeFileSync(
        join(homeA, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            sharedStdio: { command: process.execPath, args: [script, 'home'], disabled: true },
            sharedHttp: { url: srv.url, disabled: true },
          },
        }),
        'utf8',
      );

      const rejStdio = await rtA.execute({ name: 'local_mcp', input: { server: 'sharedStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
      const rejHttp = await rtA.execute({ name: 'local_mcp', input: { server: 'sharedHttp', action: 'call_tool', tool: 'ping', arguments: {} } });
      expect(rejStdio?.ok).toBe(false);
      expect(rejHttp?.ok).toBe(false);
      expect(JSON.parse(rejStdio!.content)).toMatchObject({ ok: false, server: 'sharedStdio', code: 'mcp_server_disabled' });
      expect(JSON.parse(rejHttp!.content)).toMatchObject({ ok: false, server: 'sharedHttp', code: 'mcp_server_disabled' });

      // homeB's pooled stdio process and HTTP session must stay alive.
      expect(srv.deletedSessions.length).toBe(0);
      expect(isPidAlive(pidBefore)).toBe(true);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 1, httpCount: 1 });

      const bStdioAfter = await rtB.execute({ name: 'local_mcp', input: { server: 'sharedStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
      const bHttpAfter = await rtB.execute({ name: 'local_mcp', input: { server: 'sharedHttp', action: 'call_tool', tool: 'ping', arguments: {} } });
      expect(bStdioAfter?.ok && bHttpAfter?.ok).toBe(true);
      expect(extractPid(bStdioAfter!.content)).toBe(pidBefore);
      expect(bHttpAfter!.content).toBe(bHttpBefore!.content);

      await releaseMcpPoolOwner('home-owner-b');
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 0 });
      await expect.poll(() => srv.deletedSessions, { timeout: 2000 }).toEqual(['crosshome-sid-1']);
      await expect.poll(() => isPidAlive(pidBefore), { timeout: 2000 }).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('releases only the calling owner signature for explicit options.servers on mid-run trust revocation', async () => {
    const root = makeTempDir('osmat-mcp-explicit-owner-revoke-');
    const homeA = join(root, 'home-a');
    const homeB = join(root, 'home-b');
    const projA = join(root, 'proj-a');
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    mkdirSync(join(projA, '.Osmat'), { recursive: true });
    const script = writeTestStdioServer(root);

    writeFileSync(
      join(projA, '.Osmat', 'mcp.json'),
      JSON.stringify({ mcpServers: { wsStdio: { command: process.execPath, args: [script, 'exp'] } } }),
      'utf8',
    );
    expect(approveProjectMcpConfig(projA, homeA).ok).toBe(true);
    expect(approveProjectMcpConfig(projA, homeB).ok).toBe(true);

    const explicitServers = loadLocalMcpServers({ osmatHomeDir: homeA, workspaceRoot: projA });
    const rtA = buildLocalMcpToolsRuntime({
      osmatHomeDir: homeA,
      workspaceRoot: projA,
      ownerId: 'explicit-a',
      servers: explicitServers,
    })!;
    const rtB = buildLocalMcpToolsRuntime({
      osmatHomeDir: homeB,
      workspaceRoot: projA,
      ownerId: 'explicit-b',
      servers: explicitServers,
    })!;
    // Clear the non-owner scope records created by the initial loadLocalMcpServers helper call.
    await trustWorkspaceLocalMcpConfig(false, { osmatHomeDir: homeA, workspaceRoot: projA });
    expect(approveProjectMcpConfig(projA, homeA).ok).toBe(true);

    const callA = await rtA.execute({ name: 'local_mcp', input: { server: 'wsStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
    const callB = await rtB.execute({ name: 'local_mcp', input: { server: 'wsStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
    expect(callA?.ok && callB?.ok).toBe(true);
    const pid = extractPid(callB!.content);
    expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 1, httpCount: 0 });

    // Revoke homeA: rtA drops only explicit-a's signature; explicit-b keeps the process alive.
    expect(revokeProjectMcpConfig(projA, homeA)).toBe(true);
    const rejA = await rtA.execute({ name: 'local_mcp', input: { server: 'wsStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
    expect(rejA?.ok).toBe(false);
    expect(JSON.parse(rejA!.content)).toMatchObject({ code: 'workspace_mcp_unapproved' });
    expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 1, httpCount: 0 });
    expect(isPidAlive(pid)).toBe(true);

    // Revoke homeB: rtB drops explicit-b's signature; with 0 refs left, the process is evicted.
    expect(revokeProjectMcpConfig(projA, homeB)).toBe(true);
    const rejB = await rtB.execute({ name: 'local_mcp', input: { server: 'wsStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
    expect(rejB?.ok).toBe(false);
    expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 0 });
    await expect.poll(() => isPidAlive(pid), { timeout: 2000 }).toBe(false);
  });

  it('evicts disabled or deleted workspace servers immediately across sibling homes when .Osmat/mcp.json changes', async () => {
    const root = makeTempDir('osmat-mcp-crosshome-ws-disable-');
    const homeA = join(root, 'home-a');
    const homeB = join(root, 'home-b');
    const projA = join(root, 'proj-a');
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    mkdirSync(join(projA, '.Osmat'), { recursive: true });
    const script = writeTestStdioServer(root);
    const srv = await startHttpMcpServer();

    try {
      const wsPath = join(projA, '.Osmat', 'mcp.json');
      writeFileSync(
        wsPath,
        JSON.stringify({
          mcpServers: {
            wsStdio: { command: process.execPath, args: [script, 'ws'] },
            wsHttp: { url: srv.url },
          },
        }),
        'utf8',
      );
      expect(approveProjectMcpConfig(projA, homeA).ok).toBe(true);
      expect(approveProjectMcpConfig(projA, homeB).ok).toBe(true);

      const rtA = buildLocalMcpToolsRuntime({ osmatHomeDir: homeA, workspaceRoot: projA, ownerId: 'ws-a' })!;
      const rtB = buildLocalMcpToolsRuntime({ osmatHomeDir: homeB, workspaceRoot: projA, ownerId: 'ws-b' })!;

      const aStdio = await rtA.execute({ name: 'local_mcp', input: { server: 'wsStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
      const aHttp = await rtA.execute({ name: 'local_mcp', input: { server: 'wsHttp', action: 'call_tool', tool: 'ping', arguments: {} } });
      const bStdio = await rtB.execute({ name: 'local_mcp', input: { server: 'wsStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
      const bHttp = await rtB.execute({ name: 'local_mcp', input: { server: 'wsHttp', action: 'call_tool', tool: 'ping', arguments: {} } });
      expect(aStdio?.ok && aHttp?.ok && bStdio?.ok && bHttp?.ok).toBe(true);
      const pid1 = extractPid(aStdio!.content);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 1, httpCount: 1 });

      // 1. homeA edits projA/.Osmat/mcp.json to disable both servers; homeB NEVER reloads.
      const saved = await saveLocalMcpConfigAndReload(
        'workspace',
        JSON.stringify({
          mcpServers: {
            wsStdio: { command: process.execPath, args: [script, 'ws'], disabled: true },
            wsHttp: { url: srv.url, disabled: true },
          },
        }),
        { osmatHomeDir: homeA, workspaceRoot: projA },
      );
      expect(saved.ok).toBe(true);
      expect(isProjectMcpApproved(projA, homeB)).toBe(false);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 0 });
      await expect.poll(() => srv.deletedSessions, { timeout: 2000 }).toEqual(['crosshome-sid-1']);
      await expect.poll(() => isPidAlive(pid1), { timeout: 2000 }).toBe(false);

      // 2. Re-enable and approve in both homes, warm again, then delete projA/.Osmat/mcp.json and reload from homeA only.
      writeFileSync(
        wsPath,
        JSON.stringify({
          mcpServers: {
            wsStdio: { command: process.execPath, args: [script, 'ws-v2'] },
            wsHttp: { url: `${srv.url}?v=2` },
          },
        }),
        'utf8',
      );
      expect(approveProjectMcpConfig(projA, homeA).ok).toBe(true);
      expect(approveProjectMcpConfig(projA, homeB).ok).toBe(true);

      const rtA2 = buildLocalMcpToolsRuntime({ osmatHomeDir: homeA, workspaceRoot: projA, ownerId: 'ws-a2' })!;
      const rtB2 = buildLocalMcpToolsRuntime({ osmatHomeDir: homeB, workspaceRoot: projA, ownerId: 'ws-b2' })!;
      const aStdio2 = await rtA2.execute({ name: 'local_mcp', input: { server: 'wsStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
      const aHttp2 = await rtA2.execute({ name: 'local_mcp', input: { server: 'wsHttp', action: 'call_tool', tool: 'ping', arguments: {} } });
      const bStdio2 = await rtB2.execute({ name: 'local_mcp', input: { server: 'wsStdio', action: 'call_tool', tool: 'probe', arguments: {} } });
      const bHttp2 = await rtB2.execute({ name: 'local_mcp', input: { server: 'wsHttp', action: 'call_tool', tool: 'ping', arguments: {} } });
      expect(aStdio2?.ok && aHttp2?.ok && bStdio2?.ok && bHttp2?.ok).toBe(true);
      const pid2 = extractPid(aStdio2!.content);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 1, httpCount: 1 });

      rmSync(wsPath, { force: true });
      expect(loadLocalMcpServers({ osmatHomeDir: homeA, workspaceRoot: projA })).toEqual([]);
      expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 0 });
      await expect.poll(() => srv.deletedSessions, { timeout: 2000 }).toEqual(['crosshome-sid-1', 'crosshome-sid-2']);
      await expect.poll(() => isPidAlive(pid2), { timeout: 2000 }).toBe(false);
    } finally {
      await srv.close();
    }
  });

  it('requires explicit approval after a workspace edit and isolates the newly approved server from other homes', async () => {
    const root = makeTempDir('osmat-mcp-crosshome-partial-');
    const homeA = join(root, 'home-a');
    const homeB = join(root, 'home-b');
    const projA = join(root, 'proj-a');
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    mkdirSync(join(projA, '.Osmat'), { recursive: true });
    const script = writeTestStdioServer(root);

    writeFileSync(
      join(projA, '.Osmat', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          srvKeep: { command: process.execPath, args: [script, 'keep'] },
          srvDrop: { command: process.execPath, args: [script, 'drop'] },
        },
      }),
      'utf8',
    );
    expect(approveProjectMcpConfig(projA, homeA).ok).toBe(true);
    expect(approveProjectMcpConfig(projA, homeB).ok).toBe(true);

    const rtA = buildLocalMcpToolsRuntime({ osmatHomeDir: homeA, workspaceRoot: projA, ownerId: 'partial-a' })!;
    const rtB = buildLocalMcpToolsRuntime({ osmatHomeDir: homeB, workspaceRoot: projA, ownerId: 'partial-b' })!;
    const keepRes = await rtA.execute({ name: 'local_mcp', input: { server: 'srvKeep', action: 'call_tool', tool: 'probe', arguments: {} } });
    const dropRes = await rtA.execute({ name: 'local_mcp', input: { server: 'srvDrop', action: 'call_tool', tool: 'probe', arguments: {} } });
    await rtB.execute({ name: 'local_mcp', input: { server: 'srvKeep', action: 'call_tool', tool: 'probe', arguments: {} } });
    await rtB.execute({ name: 'local_mcp', input: { server: 'srvDrop', action: 'call_tool', tool: 'probe', arguments: {} } });
    const keepPid = extractPid(keepRes!.content);
    const dropPid = extractPid(dropRes!.content);
    expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 2, httpCount: 0 });

    const saved = await saveLocalMcpConfigAndReload(
      'workspace',
      JSON.stringify({
        mcpServers: {
          srvKeep: { command: process.execPath, args: [script, 'keep'] },
          srvDrop: { command: process.execPath, args: [script, 'drop'], disabled: true },
        },
      }),
      { osmatHomeDir: homeA, workspaceRoot: projA },
    );
    expect(saved.ok).toBe(true);
    expect(isProjectMcpApproved(projA, homeA)).toBe(false);
    expect(isProjectMcpApproved(projA, homeB)).toBe(false);
    expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 0, httpCount: 0 });
    await expect.poll(() => isPidAlive(dropPid), { timeout: 2000 }).toBe(false);
    await expect.poll(() => isPidAlive(keepPid), { timeout: 2000 }).toBe(false);

    const approved = await trustWorkspaceLocalMcpConfig(true, { osmatHomeDir: homeA, workspaceRoot: projA });
    expect(approved.ok).toBe(true);
    const refreshed = buildLocalMcpToolsRuntime({ osmatHomeDir: homeA, workspaceRoot: projA, ownerId: 'partial-a' })!;
    const result = await refreshed.execute({ name: 'local_mcp', input: { server: 'srvKeep', action: 'call_tool', tool: 'probe', arguments: {} } });
    const newPid = extractPid(result!.content);
    expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 1, httpCount: 0 });
    expect(loadLocalMcpServers({ osmatHomeDir: homeB, workspaceRoot: projA })).toEqual([]);
    expect(getLocalMcpPoolStats()).toEqual({ stdioCount: 1, httpCount: 0 });
    expect(isPidAlive(newPid)).toBe(true);
  });
});
