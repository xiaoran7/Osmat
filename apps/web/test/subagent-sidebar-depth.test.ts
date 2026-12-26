/** Regression for the sidebar's bounded ancestor walk with concrete session rows. */
import { describe, expect, it } from 'vitest';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteFold';
import { buildAgentHubSidebarModel } from '../src/lib/agenthubSessionTree';

const runner: RemoteRunnerInfo = {
  id: 'fixture-pc', deviceName: 'Fixture', online: true, workspaces: ['workspace'], candidates: [],
  hostGeneration: 'fixture-generation', workspaceLabels: {}, remoteFsSupported: false,
};

function makeSessions(length: number, cycle: boolean, declared: boolean): RemoteSessionInfo[] {
  return Array.from({ length }, (_, i) => ({
    runnerId: runner.id, hubSessionId: `hub-${i}`, providerSessionId: `node-${i}`,
    title: `Session ${i}`, agent: 'codex', workspacePath: 'workspace', executionState: 'idle',
    controlConnected: false, online: true, hostGeneration: runner.hostGeneration, lastActivityAtMs: i + 1,
    parentProviderSessionId: i > 0 ? `node-${i - 1}` : cycle ? `node-${length - 1}` : undefined,
    subagents: declared && (i < length - 1 || cycle)
      ? [{ id: `sub-${(i + 1) % length}`, providerSessionId: `node-${(i + 1) % length}`, title: `Session ${(i + 1) % length}` }]
      : [],
  }));
}

describe('sidebar bounded ancestry', () => {
  it('preserves concrete rows and their search results without synthesized duplicates beyond the cap', () => {
    for (const length of [2, 8, 9, 10, 12]) for (const cycle of [false, true]) for (const declared of [false, true]) {
      const sessions = makeSessions(length, cycle, declared);
      const params = {
        runners: [runner], sessions, selectedRunnerId: 'all', selectedAgentId: 'all',
        pendingCountForSession: () => 0, isEn: true,
      };
      const flatten = (searchQuery: string) => buildAgentHubSidebarModel({ ...params, searchQuery })
        .items.flatMap((item) => [item, ...(item.childItems ?? [])]);
      const rows = flatten('');
      expect(rows).toHaveLength(length);
      expect(new Set(rows.map((row) => row.providerSessionId)).size).toBe(length);
      expect(rows.every((row) => row.kind === 'bound')).toBe(true);
      expect(flatten(`Session ${length - 1}`).some((row) => row.providerSessionId === `node-${length - 1}`)).toBe(true);
    }
  });
});
