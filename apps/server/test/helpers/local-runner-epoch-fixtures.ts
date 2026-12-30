/**
 * Shared fixture helper for cross-account `LocalOsmatRunnerDirectClient` concurrency tests.
 * Author: Tanner
 */
import type { AgentHubRunnerSidecarManager } from '../../src/agenthub-runner-sidecar.js';
import { LocalOsmatRunnerDirectClient } from '../../src/local-runner-direct.js';
import type { ProductStore } from '../../src/product-store.js';

export function createAccountSwitchConcurrencyClient(wsA: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let blocked = true;
  let eventsCalls = 0;

  const client = new LocalOsmatRunnerDirectClient({
    runnerSidecar: {
      getStatus: async () => ({
        running: true,
        port: 4200,
        deviceId: 'pc-ep',
        deviceName: 'PC',
        hostGeneration: 'gen-1',
      }),
      getCandidateLocalWebTokens: () => [],
    } as unknown as AgentHubRunnerSidecarManager,
    productStore: {
      getSettings: () => ({ defaultModelId: '' }),
      listSessionSummaries: () => [],
      getActiveRun: () => undefined,
    } as unknown as ProductStore,
    fetchImpl: async (input) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === '/api/events') {
        const isFirst = ++eventsCalls === 1;
        if (isFirst) await gate;
        const ev = isFirst
          ? {
              cursor: 5,
              payload: {
                type: 'event',
                event: {
                  kind: 'item/agentMessage/delta',
                  hub_session_id: 'h1',
                  raw: { params: { itemId: 'm1', delta: 'SEC_A:' } },
                },
              },
            }
          : {
              cursor: 6,
              payload: {
                type: 'event',
                event: {
                  kind: 'item/completed',
                  hub_session_id: 'h1',
                  raw: { params: { item: { id: 'm1', type: 'agentMessage', text: 'SEC_A:b' } } },
                },
              },
            };
        return Response.json({ ok: true, result: { cursor: ev.cursor, events: [ev] } });
      }
      if (blocked && pathname === '/api/snapshot') await gate;
      return Response.json({
        ok: true,
        result: {
          cursor: 5,
          sessions: [{ hub_session_id: 'h1', workspace_path: '/repo/x', agent: 'codex' }],
          workspaces: ['/repo/x'],
          candidates: [],
        },
      });
    },
  });

  const cloudBodyA = {
    ok: true,
    runners: [{ runner_id: 'pc-ep', online: true, hello: { workspaces: [wsA], workspace_labels: { [wsA]: '/repo/x' } } }],
    sessions: [],
  };

  return {
    client,
    cloudBodyA,
    release: () => {
      blocked = false;
      release();
    },
  };
}
