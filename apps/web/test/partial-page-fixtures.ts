import type { RemoteEventEnvelope, RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';

export const RUNNER_ID = 'desk-1';
export const HUB_ID = 'hub-multi';
export const WORKSPACE = 'ws-test-multi';

export const runner: RemoteRunnerInfo = {
  id: RUNNER_ID, online: true, hostGeneration: 'gen-1', universalPreview: true, hasFullDiscovery: true,
  workspaces: [WORKSPACE], workspaceLabels: {}, remoteFsSupported: true, candidates: [],
};

export const session: RemoteSessionInfo = {
  runnerId: RUNNER_ID, hubSessionId: HUB_ID, providerSessionId: 'native-multi', agent: 'codex',
  online: true, controlConnected: true, hostGeneration: 'gen-1', workspacePath: WORKSPACE,
  executionState: 'idle', currentTurnId: null, lastActivityAtMs: 1_000, title: 'Multi-page session',
};

export function makeMessageEvent(cursor: number, id: string, text: string, turnId: string): RemoteEventEnvelope {
  return {
    cursor, runner_id: RUNNER_ID,
    payload: {
      type: 'event',
      event: {
        kind: 'item/completed', hub_session_id: HUB_ID,
        raw: { params: { turnId, item: { type: 'agentMessage', id, text, phase: 'final_answer' } } },
      },
    },
  };
}

export function makeDetailResponse(cursor = 400) {
  return {
    provider: 'codex', cursor, replay_epoch: 'epoch-1', commands: [],
    resume: { transcript: null, approvals: null },
    binding: {
      hub_session_id: HUB_ID, provider_session_id: 'native-multi', execution_state: 'idle',
      control_connected: true, current_turn_id: null, workspace_path: WORKSPACE, host_generation: 'gen-1',
    },
  };
}

export function makeSessionsSnapshot() {
  return {
    cursor: 400,
    runners: [{
      runner_id: RUNNER_ID, online: true, host_generation: 'gen-1',
      universal_preview: true, workspaces: [WORKSPACE], candidates: [],
    }],
    sessions: [{
      runner_id: RUNNER_ID, ...makeDetailResponse().binding, provider: 'codex', online: true,
      last_activity_at_ms: 1_000, title: 'Multi-page session',
    }],
  };
}
