import type {
  AgentHubRemoteSession,
  AgentHubWorkstation,
  OsmatPluginManifest,
} from '@osmat/protocol';

export interface AgentHubFleetDescriptor {
  connected: boolean;
  workstations: AgentHubWorkstation[];
  sessions: AgentHubRemoteSession[];
  acpManifestJson: Record<string, unknown>;
}

/**
 * Returns Osmat's own ACP manifest metadata with an honest unconnected fleet state.
 * Real workstations and remote sessions are fetched exclusively from a configured
 * AgentHub Gateway (`/v3/remote/sessions`) — zero mock hosts or fake sessions.
 */
export function getUnconnectedAgentHubFleet(): AgentHubFleetDescriptor {
  return {
    connected: false,
    workstations: [],
    sessions: [],
    acpManifestJson: {
      schema_version: 1,
      id: 'osmat',
      name: 'Osmat Adaptive Agent',
      version: '2.10.5',
      author: 'Tanner',
      session_prefix: 'osmat_',
      description:
        'Adaptive Harness Cross-Platform Agent supporting Pi-Sovereign, OMO-Guarded Hashline, and Mobile Edge delegation.',
      runtime: {
        protocol: 'acp',
        command: 'node',
        args: ['dist/acp-server.js'],
      },
    },
  };
}

export function createAgentHubPluginManifest(enabled = true): OsmatPluginManifest {
  return {
    id: 'agenthub-remote-v3',
    name: 'AgentHub Remote v3 Gateway Client',
    version: '2.10.5',
    category: 'workstation-fleet',
    enabled,
    status: enabled ? 'ready' : 'disabled',
    description:
      'Direct Remote v3 client for external AgentHub Gateway & Runner (xiaoran7/agenthub): login, remote session takeover, SSE streaming, prompt dispatch, and control release.',
    capabilities: [
      'POST /v1/auth/login',
      'GET /v3/remote/sessions',
      'GET /v3/remote/sessions/:runnerId/:hubId',
      'GET /v3/remote/events',
      'GET /v3/remote/runners/:runnerId/hello',
      'POST /v3/remote/runners/:runnerId/commands',
      'GET /v3/remote/stream',
      'GET /v3/remote/plugins',
    ],
  };
}
