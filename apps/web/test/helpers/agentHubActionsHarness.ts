import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { vi } from 'vitest';
import type { RemoteSessionInfo } from '../../src/lib/agenthubRemoteClient';
import type { OptimisticRemotePrompt } from '../../src/state/agentHubFsm';
import { createTimerBag } from '../../src/state/ephemeralStores';
import { useAgentHubActions } from '../../src/state/useAgentHubActions';
import { createIdempotencyGuard } from '../../src/utils/experienceContinuity';

export function makeRemoteTestSession(hubSessionId: string, runnerId = 'pc'): RemoteSessionInfo {
  return {
    runnerId,
    hubSessionId,
    title: hubSessionId,
    agent: 'codex',
    workspacePath: '/repo',
    executionState: 'idle',
    controlConnected: true,
    hostGeneration: 'gen-1',
    online: true,
    currentTurnId: null,
  };
}

export function mountAgentHubActions(
  activeSession: RemoteSessionInfo,
  sessions: RemoteSessionInfo[] = [activeSession],
  onSetPrompts?: () => void,
) {
  let prompts: OptimisticRemotePrompt[] = [];
  const connectionEpochRef = { current: 1 };
  let actions!: ReturnType<typeof useAgentHubActions>;
  function Harness() {
    actions = useAgentHubActions({
      runners: [],
      sessionsRef: { current: sessions },
      navigationEpochRef: { current: 1 },
      connectionEpochRef,
      activeSession,
      activeRunner: null,
      canonicalItems: [],
      optimisticPrompts: prompts,
      setOptimisticPrompts: (updater) => {
        onSetPrompts?.();
        prompts = typeof updater === 'function' ? updater(prompts) : updater;
      },
      setSessions: vi.fn(),
      setActiveTarget: vi.fn(),
      setControlPhase: vi.fn(),
      setGlobalApprovals: vi.fn(),
      setGlobalQuestions: vi.fn(),
      refreshSnapshot: vi.fn(async () => {}),
      refreshActiveHistory: vi.fn(async () => {}),
      idempotencyRef: { current: createIdempotencyGuard() },
      timersRef: { current: createTimerBag() },
      onToastRef: { current: vi.fn() },
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return { actions, getPrompts: () => prompts, connectionEpochRef };
}

export function stubDeferredCommandFetch() {
  const posts: Array<{ url: string; hub: string; cmdId: string }> = [];
  const resolvers = new Map<string, () => void>();
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { hub_session_id: string; client_cmd_id: string };
    posts.push({ url, hub: body.hub_session_id, cmdId: body.client_cmd_id });
    return new Promise<Response>((resolve) => {
      resolvers.set(body.client_cmd_id, () =>
        resolve(Response.json({
          receipt: { client_cmd_id: body.client_cmd_id, status: 'accepted', result: { turn: { id: `t_${body.hub_session_id}` } } },
        })));
    });
  }));
  return {
    posts,
    resolveCmd: (cmdId: string) => resolvers.get(cmdId)?.(),
    resolveAll: () => { resolvers.forEach((fn) => fn()); },
  };
}
