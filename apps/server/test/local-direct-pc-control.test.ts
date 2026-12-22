/**
 * Regression tests for server-side local-direct `pc_control` parity (`local-direct-pc-control.test.ts`).
 * Covers:
 * 1) Canonical `ws-*` workspace ID derivation matching `vendor/agenthub/crates/runner/src/privacy.rs`
 * 2) `pc_list_devices` discovering local runner workspaces while AgentHub Cloud is unconfigured
 * 3) `dispatch_session` resolving `ws-*` IDs, returning live local cursor, and mapping local 502 to `COMMAND_OUTCOME_UNKNOWN`
 * 4) `read_session` with camelCase & snake_case aliases, local reply folding, and honest `COMMAND_STATUS_UNAVAILABLE`
 * Author: Tanner
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentHubGatewayClient } from '../src/agenthub-client.js';
import { CrossDeviceBridge } from '../src/cross-device-bridge.js';
import {
  foldLocalAssistantReplies,
  LocalCommandOutcomeLedger,
  normalizeLocalWorkspaces,
  workspaceIdForPath,
} from '../src/local-pc-control.js';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { REMOTE_WORKSPACE_ID_RE } from '../src/local-runner-merge.js';
import { ProductStore } from '../src/product-store.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('Server-side local-direct pc_control parity', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  function startStubRunner(handler: (method: string, url: URL, body: Record<string, unknown>) => {
    status: number;
    body?: unknown;
    html?: string;
    drop?: boolean;
  }): Promise<{ server: Server; port: number }> {
    return new Promise((resolveDone) => {
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          let parsed: Record<string, unknown> = {};
          try {
            const text = Buffer.concat(chunks).toString('utf8');
            if (text.trim()) parsed = JSON.parse(text) as Record<string, unknown>;
          } catch {
            parsed = {};
          }
          const out = handler((req.method ?? 'GET').toUpperCase(), url, parsed);
          if (out.drop) {
            req.socket.destroy();
            return;
          }
          if (out.html !== undefined) {
            res.writeHead(out.status, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(out.html);
            return;
          }
          res.writeHead(out.status, JSON_HEADERS);
          res.end(JSON.stringify(out.body ?? {}));
        });
      });
      server.listen(0, '127.0.0.1', () => {
        const port = (server.address() as AddressInfo).port;
        cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
        resolveDone({ server, port });
      });
    });
  }

  it('derives canonical ws-* workspace IDs matching Rust privacy.rs formula', () => {
    const winA = workspaceIdForPath('C:\\Users\\alice\\code\\my-app', 'C:\\Users\\other');
    const winB = workspaceIdForPath('c:/users/alice/code/my-app/', 'C:\\Users\\other');
    const winUnc = workspaceIdForPath('\\\\?\\C:\\Users\\alice\\code\\my-app\\', 'C:\\Users\\other');
    const expectedHash = createHash('sha256')
      .update('agenthub_workspace_v1:c:/users/alice/code/my-app')
      .digest('hex')
      .slice(0, 16);

    expect(winA).toBe(`ws-my-app-${expectedHash}`);
    expect(winB).toBe(winA);
    expect(winUnc).toBe(winA);
    expect(REMOTE_WORKSPACE_ID_RE.test(winA)).toBe(true);

    const homeWs = workspaceIdForPath('/home/alice/', '/home/alice');
    expect(homeWs.startsWith('ws-home-')).toBe(true);
    expect(REMOTE_WORKSPACE_ID_RE.test(homeWs)).toBe(true);

    const longName = workspaceIdForPath('/work/a-very-long-workspace-name-exceeding-24-chars!@#');
    expect(REMOTE_WORKSPACE_ID_RE.test(longName)).toBe(true);

    const normalized = normalizeLocalWorkspaces(['C:\\Users\\dev\\Osmat', 'c:/users/dev/Osmat/']);
    expect(normalized.workspaces).toHaveLength(1);
    expect(REMOTE_WORKSPACE_ID_RE.test(normalized.workspaces[0]!)).toBe(true);
    expect(normalized.workspaceLabels[normalized.workspaces[0]!]).toBe('c:/users/dev/Osmat');
  });

  it('folds delta and completed assistant message events without duplication and enforces bounded ledger', () => {
    const folded = foldLocalAssistantReplies([
      {
        cursor: 11,
        payload: {
          type: 'event',
          event: {
            kind: 'item/agentMessage/delta',
            raw: { params: { itemId: 'msg-1', delta: 'Hello ' } },
          },
        },
      },
      {
        cursor: 12,
        payload: {
          type: 'event',
          event: {
            kind: 'item/agentMessage/delta',
            raw: { params: { itemId: 'msg-1', delta: 'world' } },
          },
        },
      },
      {
        cursor: 13,
        payload: {
          type: 'event',
          event: {
            kind: 'item/completed',
            binding: { execution_state: 'idle' },
            raw: { params: { item: { id: 'msg-1', type: 'agentMessage', text: 'Hello world!' } } },
          },
        },
      },
    ]);
    expect(folded.replies).toEqual([{ cursor: 13, text: 'Hello world!' }]);
    expect(folded.latestState).toBe('idle');
    expect(folded.maxCursor).toBe(13);

    const ledger = new LocalCommandOutcomeLedger(2);
    ledger.record({ runnerId: 'r1', commandId: 'c1', hubSessionId: 'h1', status: 'accepted' });
    ledger.record({ runnerId: 'r1', commandId: 'c2', hubSessionId: 'h1', status: 'rejected', code: 'busy' });
    ledger.record({ runnerId: 'r1', commandId: 'c3', hubSessionId: 'h1', status: 'indeterminate' });
    expect(ledger.get('r1', 'c1')).toBeUndefined();
    expect(ledger.get('r1', 'c2')).toMatchObject({ status: 'rejected', code: 'busy' });
    expect(ledger.get('r1', 'c3')).toMatchObject({ status: 'indeterminate' });
  });

  it('supports pc_list_devices, dispatch_session, 502 recovery, and read_session locally when Cloud is unconfigured', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'osmat-local-pc-'));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    const runnerId = 'local-dev-pc';
    const hostGeneration = 'gen-local-parity-1';
    const rawWsPath = 'C:\\Users\\dev\\Osmat';
    const expectedWsId = workspaceIdForPath(rawWsPath);
    const executedPayloads: Array<Record<string, unknown>> = [];
    let executeMode: 'accept' | 'reject' | 'drop' = 'accept';
    let currentCursor = 17;
    const journalEvents: Array<Record<string, unknown>> = [];
    const activeSessions: Array<Record<string, unknown>> = [];

    const runner = await startStubRunner((method, url, body) => {
      if (method === 'GET' && url.pathname === '/') {
        return {
          status: 200,
          html: '<script id="app-layout-data" type="application/json">{"csrfToken":"csrf_token_0123456789abcdef"}</script>',
        };
      }
      if (method === 'GET' && url.pathname === '/api/status') {
        return {
          status: 200,
          body: {
            type: 'status',
            result: {
              host_generation: hostGeneration,
              workspaces: [rawWsPath],
              remote_enabled: false,
              remote_connected: false,
            },
          },
        };
      }
      if (method === 'GET' && url.pathname === '/api/snapshot') {
        return {
          status: 200,
          body: {
            type: 'snapshot',
            result: {
              sessions: activeSessions,
              pending_approvals: [],
              pending_questions: [],
              cursor: currentCursor,
            },
          },
        };
      }
      if (method === 'GET' && url.pathname === '/api/discover') {
        return {
          status: 200,
          body: {
            type: 'discovery',
            result: {
              candidates: [],
              available_agents: [
                { id: 'osmat', label: 'Osmat', available: true, launchable: true },
                { id: 'codex', label: 'Codex', available: true, launchable: true },
              ],
              has_more: false,
            },
          },
        };
      }
      if (method === 'GET' && url.pathname === '/api/models') {
        return { status: 200, body: { agents: {}, data: [] } };
      }
      if (method === 'POST' && url.pathname === '/api/execute') {
        executedPayloads.push(body);
        if (executeMode === 'drop') {
          return { status: 502, drop: true };
        }
        if (executeMode === 'reject') {
          return {
            status: 200,
            body: {
              type: 'receipt',
              result: {
                client_cmd_id: body.client_cmd_id,
                hub_session_id: body.hub_session_id,
                status: 'rejected',
                code: 'runner_busy',
              },
            },
          };
        }
        const hubSessionId = String(body.hub_session_id ?? '');
        activeSessions.push({
          hub_session_id: hubSessionId,
          provider_session_id: 'osmat_sess_1',
          workspace_path: rawWsPath,
          execution_state: 'idle',
          control_connected: true,
        });
        currentCursor = 21;
        journalEvents.push(
          {
            cursor: 19,
            payload: {
              type: 'event',
              event: {
                kind: 'item/agentMessage/delta',
                hub_session_id: hubSessionId,
                raw: { params: { itemId: 'reply-1', delta: 'Local ' } },
              },
            },
          },
          {
            cursor: 21,
            payload: {
              type: 'event',
              event: {
                kind: 'item/completed',
                hub_session_id: hubSessionId,
                binding: { hub_session_id: hubSessionId, execution_state: 'idle' },
                raw: { params: { item: { id: 'reply-1', type: 'agentMessage', text: 'Local reply OK' } } },
              },
            },
          },
        );
        return {
          status: 200,
          body: {
            type: 'receipt',
            result: {
              client_cmd_id: body.client_cmd_id,
              hub_session_id: hubSessionId,
              status: 'accepted',
            },
          },
        };
      }
      if (method === 'GET' && url.pathname === '/api/events') {
        const after = Number(url.searchParams.get('after') ?? 0);
        const filtered = journalEvents.filter((e) => Number(e.cursor) > after);
        return {
          status: 200,
          body: {
            type: 'events',
            result: { events: filtered, cursor: currentCursor },
          },
        };
      }
      return { status: 404, body: { error: 'not_found' } };
    });

    const productStore = new ProductStore({ dataDir: tempDir, workspaceRoot: tempDir });
    cleanups.push(async () => productStore.close());
    const agentHubClient = new AgentHubGatewayClient(productStore);
    const localRunnerDirect = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({
          running: true,
          port: runner.port,
          deviceId: runnerId,
          deviceName: 'Local Workstation',
          hostGeneration,
        }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore,
    });
    const bridge = new CrossDeviceBridge(agentHubClient, undefined, undefined, tempDir, localRunnerDirect);

    // 1. pc_list_devices discovers online local runner with canonical ws-* IDs and readable path labels
    const listed = await bridge.executeTool('pc_list_devices', {});
    expect(listed.ok).toBe(true);
    const pcs = (listed.data as { pcs: Array<{ id: string; online: boolean; workspaces?: string[]; workspaceLabels?: Record<string, string> }> }).pcs;
    expect(pcs).toHaveLength(1);
    expect(pcs[0]).toMatchObject({
      id: runnerId,
      online: true,
      workspaces: [expectedWsId],
      workspaceLabels: { [expectedWsId]: 'C:/Users/dev/Osmat' },
    });

    // 2. dispatch_session without hubSessionId resolves ws-* ID and succeeds with live local cursor (17)
    const dispatched = await bridge.executeTool('pc_control', {
      runnerId,
      action: 'dispatch_session',
      prompt: 'check local status',
    });
    expect(dispatched.ok).toBe(true);
    const dispatchData = dispatched.data as {
      runnerId: string;
      hubSessionId: string;
      workspaceId: string;
      cursor: number;
      commandId: string;
      status: string;
      accepted: boolean;
      local: boolean;
    };
    expect(dispatchData).toMatchObject({
      runnerId,
      workspaceId: expectedWsId,
      cursor: 17,
      status: 'accepted',
      accepted: true,
      local: true,
    });
    expect(executedPayloads[0]?.command).toMatchObject({
      action: 'connect',
      mode: 'create',
      workspace_path: expectedWsId,
    });

    // 3. read_session with camelCase and snake_case aliases reads local replies and command status
    const readCamel = await bridge.executeTool('pc_control', {
      runnerId,
      action: 'read_session',
      hubSessionId: dispatchData.hubSessionId,
      commandId: dispatchData.commandId,
      after: dispatchData.cursor,
    });
    expect(readCamel.ok).toBe(true);
    expect(readCamel.data).toMatchObject({
      cursor: 21,
      state: 'idle',
      commandId: dispatchData.commandId,
      status: 'accepted',
      local: true,
      replies: [{ cursor: 21, text: 'Local reply OK' }],
    });

    const readSnake = await bridge.executeTool('pc_control', {
      runner_id: runnerId,
      action: 'read_session',
      hub_session_id: dispatchData.hubSessionId,
      command_id: dispatchData.commandId,
      after: 21,
    });
    expect(readSnake.ok).toBe(true);
    expect(readSnake.data).toMatchObject({
      cursor: 21,
      state: 'idle',
      commandId: dispatchData.commandId,
      status: 'accepted',
      replies: [],
    });

    // 4. Local 502 / command_outcome_unknown maps to COMMAND_OUTCOME_UNKNOWN with indeterminate metadata
    executeMode = 'drop';
    const dropped = await bridge.executeTool('pc_control', {
      runnerId,
      action: 'dispatch_session',
      hubSessionId: dispatchData.hubSessionId,
      prompt: 'follow up during drop',
    });
    expect(dropped.ok).toBe(false);
    expect(dropped.code).toBe('COMMAND_OUTCOME_UNKNOWN');
    const droppedData = dropped.data as {
      runnerId: string;
      hubSessionId: string;
      commandId: string;
      status: string;
      local: boolean;
    };
    expect(droppedData).toMatchObject({
      runnerId,
      hubSessionId: dispatchData.hubSessionId,
      status: 'indeterminate',
      local: true,
    });
    expect(typeof droppedData.commandId).toBe('string');

    // 5. read_session with indeterminate or unknown commandId honestly returns COMMAND_STATUS_UNAVAILABLE
    const checkIndeterminate = await bridge.executeTool('pc_control', {
      runnerId,
      action: 'read_session',
      hub_session_id: dispatchData.hubSessionId,
      command_id: droppedData.commandId,
      after: 21,
    });
    expect(checkIndeterminate).toMatchObject({ ok: false, code: 'COMMAND_STATUS_UNAVAILABLE' });

    const checkUnknown = await bridge.executeTool('pc_control', {
      runnerId,
      action: 'read_session',
      hubSessionId: dispatchData.hubSessionId,
      commandId: 'xdev-nonexistent',
      after: 21,
    });
    expect(checkUnknown).toMatchObject({ ok: false, code: 'COMMAND_STATUS_UNAVAILABLE' });

    // 6. Rejected local command is recorded and reported by read_session
    executeMode = 'reject';
    const rejected = await bridge.executeTool('pc_control', {
      runnerId,
      action: 'dispatch_session',
      hubSessionId: dispatchData.hubSessionId,
      prompt: 'rejected prompt',
    });
    expect(rejected).toMatchObject({ ok: false, code: 'runner_busy' });
    const rejectedCmdId = String(executedPayloads.at(-1)?.client_cmd_id ?? '');
    const checkRejected = await bridge.executeTool('pc_control', {
      runnerId,
      action: 'read_session',
      hubSessionId: dispatchData.hubSessionId,
      commandId: rejectedCmdId,
      after: 21,
    });
    expect(checkRejected.ok).toBe(true);
    expect(checkRejected.data).toMatchObject({
      commandId: rejectedCmdId,
      status: 'rejected',
      code: 'runner_busy',
      local: true,
    });
  });
});
