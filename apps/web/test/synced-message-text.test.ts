import { expect, it } from 'vitest';
import { searchSyncedMessages } from '../src/lib/searchSyncedMessages';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

it.each([
  ['user', 'Explain <thinking>needle</thinking>', 'needle', 1],
  ['assistant', 'Answer <thinking>needle</thinking>', 'needle', 0],
  ['user', 'alpha  beta', 'alpha  beta', 1],
  ['user', 'alpha\nbeta', 'alpha beta', 1],
] as const)('searches visible %s text in "%s"', async (kind, text, query, count) => {
  const session = { runnerId: 'pc', hubSessionId: 'hub' };
  const hub = {
    sessions: [session], activeSession: session, activeItems: [{ id: 'item', kind, text }],
  } as unknown as AgentHubGlobalStore;
  const hits = await searchSyncedMessages(hub, query, new AbortController().signal);
  expect(hits).toHaveLength(count);
});
