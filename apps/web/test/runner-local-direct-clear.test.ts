import { afterEach, describe, expect, it, vi } from 'vitest';
import { mergeSlimRunnersWithoutFlash } from '../src/state/agentHubDiff';
import { takeOverIdleCodex } from '../src/lib/codexTakeover';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';

const PROVIDER_SESSION_ID = '01234567-1234-4321-9123-123456789abc';
const WORKSPACE_PATH = 'ws-local-direct-clear-001';

function makeRunner(overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id: 'runner-1',
    online: true,
    hostGeneration: 'gen-1',
    deviceName: 'Workstation',
    workspaces: [WORKSPACE_PATH],
    workspaceLabels: { [WORKSPACE_PATH]: 'Osmat' },
    remoteFsSupported: true,
    candidates: [
      {
        provider: 'codex',
        providerSessionId: PROVIDER_SESSION_ID,
        executionState: 'idle',
        desktopActive: false,
        workspacePath: WORKSPACE_PATH,
        title: 'Idle Codex',
      },
    ],
    hasFullDiscovery: true,
    ...overrides,
  };
}

describe('runner localDirect clearing on gateway-only snapshots', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('clears localDirect to false when an incoming gateway snapshot omits localDirect and preserves true when explicit', () => {
    const prevLocal = makeRunner({ localDirect: true });
    const incomingGatewayOnly = makeRunner({
      localDirect: undefined,
      workspaces: [],
      workspaceLabels: {},
      candidates: [],
      hasFullDiscovery: false,
    });

    const cleared = mergeSlimRunnersWithoutFlash([prevLocal], [incomingGatewayOnly]);
    expect(cleared[0]?.localDirect).toBe(false);

    const incomingStillLocal = makeRunner({ localDirect: true });
    const preserved = mergeSlimRunnersWithoutFlash([prevLocal], [incomingStillLocal]);
    expect(preserved[0]?.localDirect).toBe(true);
  });

  it('allows takeOverIdleCodex to succeed via gateway after a gateway-only snapshot clears localDirect', async () => {
    const prevLocal = makeRunner({ localDirect: true });
    const gatewayOnlyIncoming = makeRunner({
      localDirect: undefined,
      workspaces: [],
      workspaceLabels: {},
      candidates: [],
      hasFullDiscovery: false,
    });
    const [mergedRunner] = mergeSlimRunnersWithoutFlash([prevLocal], [gatewayOnlyIncoming]);
    expect(mergedRunner?.localDirect).toBe(false);

    const targetSession: RemoteSessionInfo = {
      runnerId: 'runner-1',
      hubSessionId: 'hub-1',
      hostGeneration: 'gen-1',
      title: 'Idle Codex',
      agent: 'codex',
      workspacePath: WORKSPACE_PATH,
      providerSessionId: PROVIDER_SESSION_ID,
      online: true,
      executionState: 'idle',
      controlConnected: false,
      currentTurnId: null,
    };

    const gatewayBinding = {
      hub_session_id: 'hub-1',
      provider_session_id: PROVIDER_SESSION_ID,
      workspace_path: WORKSPACE_PATH,
      host_generation: 'gen-1',
      execution_state: 'idle',
      control_connected: false,
      current_turn_id: null,
    };

    const fetchMock = vi.fn(async (_url: string, options?: RequestInit) => {
      if (options?.method === 'POST') {
        const { client_cmd_id } = JSON.parse(String(options.body));
        return Response.json({
          receipt: {
            client_cmd_id,
            status: 'accepted',
            result: { binding: { ...gatewayBinding, control_connected: true } },
          },
        });
      }
      return Response.json({
        runners: [
          {
            runner_id: 'runner-1',
            online: true,
            hello: {
              host_generation: 'gen-1',
              discovery: {
                candidates: [
                  {
                    provider_session_id: PROVIDER_SESSION_ID,
                    provider: 'codex',
                    desktop_active: false,
                    execution_state: 'idle',
                  },
                ],
              },
            },
          },
        ],
        sessions: [
          {
            runner_id: 'runner-1',
            provider: 'codex',
            online: true,
            binding: gatewayBinding,
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await takeOverIdleCodex(
      targetSession,
      new AbortController().signal,
      vi.fn(),
      Boolean(mergedRunner?.localDirect),
    );
    expect(result.controlConnected).toBe(true);
    expect(result.hubSessionId).toBe('hub-1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
