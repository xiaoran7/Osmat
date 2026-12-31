import { expect, it } from 'vitest';
import { buildCleanRunnerWorkspaces } from '../src/lib/agenthubWorkspaceFormat';
import { makeRunner } from './helpers/agentHubUxFixtures';

it('keeps normal project names beginning with temp or tmp while filtering temporary workspaces', () => {
  const workspaceLabels = {
    'ws-templates-f8b6c3e64a39': 'D:/Projects/Templates',
    'ws-tmpcleaner-0123456789ab': 'D:/Projects/tmpCleaner',
    'ws-tmp-fedcba987654': 'D:/Temp',
    'ws-demo-1234567890ab': '/tmp/demo',
  };
  const runner = makeRunner({ workspaces: Object.keys(workspaceLabels), workspaceLabels, candidates: [] });
  expect(buildCleanRunnerWorkspaces(runner).map(item => item.name).sort()).toEqual(['Templates', 'tmpCleaner']);
});
