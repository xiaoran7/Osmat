import { describe, expect, it } from 'vitest';
import {
  parseLocalLiveSnapshot,
  upsertLocalRunnerEntry,
  type LocalRunnerLightSnapshot,
  type VerifiedLocalRunnerStatus,
} from '../src/local-runner-snapshot-helpers.js';
import { buildLocalDirectDiscovery } from '../src/local-runner-merge.js';

function makeStatus(): VerifiedLocalRunnerStatus {
  return {
    installed: true,
    running: true,
    port: 4399,
    binaryPath: '/usr/local/bin/osmat-runner',
    deviceId: 'runner-local-1',
    deviceName: 'Dev Box',
    hostGeneration: 'gen-1',
  };
}

function makeLight(): LocalRunnerLightSnapshot {
  return {
    runnerId: 'runner-local-1',
    deviceName: 'Dev Box',
    hostGeneration: 'gen-1',
    port: 4399,
    sessions: [],
    pendingApprovals: [],
    pendingQuestions: [],
    cursor: 1,
  };
}

describe('tri-state local discovery flags (codexGoal & codexTurnSteer)', () => {
  it('leaves codexGoal and codexTurnSteer undefined when discoverResOk is false or fields are omitted', () => {
    const failedDiscover = parseLocalLiveSnapshot({
      status: makeStatus(),
      statusResJson: { host_generation: 'gen-1', workspaces: [] },
      snapResJson: { sessions: [], cursor: 1 },
      discoverResOk: false,
      discoverResJson: { codex_goal: false, codex_turn_steer: false },
      modelsResJson: null,
      defaultRunnerId: 'runner-local-1',
    });
    expect(failedDiscover?.codexGoal).toBeUndefined();
    expect(failedDiscover?.codexTurnSteer).toBeUndefined();

    const omittedFields = parseLocalLiveSnapshot({
      status: makeStatus(),
      statusResJson: { host_generation: 'gen-1', workspaces: [] },
      snapResJson: { sessions: [], cursor: 1 },
      discoverResOk: true,
      discoverResJson: { candidates: [] },
      modelsResJson: null,
      defaultRunnerId: 'runner-local-1',
    });
    expect(omittedFields?.codexGoal).toBeUndefined();
    expect(omittedFields?.codexTurnSteer).toBeUndefined();
  });

  it('returns explicit true or false when discoverResOk is true and payload provides booleans', () => {
    const explicitTrue = parseLocalLiveSnapshot({
      status: makeStatus(),
      statusResJson: { host_generation: 'gen-1', workspaces: [] },
      snapResJson: { sessions: [], cursor: 1 },
      discoverResOk: true,
      discoverResJson: { candidates: [], codex_goal: true, codex_turn_steer: true },
      modelsResJson: null,
      defaultRunnerId: 'runner-local-1',
    });
    expect(explicitTrue?.codexGoal).toBe(true);
    expect(explicitTrue?.codexTurnSteer).toBe(true);

    const explicitFalse = parseLocalLiveSnapshot({
      status: makeStatus(),
      statusResJson: { host_generation: 'gen-1', workspaces: [] },
      snapResJson: { sessions: [], cursor: 1 },
      discoverResOk: true,
      discoverResJson: { candidates: [], codex_goal: false, codex_turn_steer: false },
      modelsResJson: null,
      defaultRunnerId: 'runner-local-1',
    });
    expect(explicitFalse?.codexGoal).toBe(false);
    expect(explicitFalse?.codexTurnSteer).toBe(false);
  });

  it('preserves Cloud /hello codex_turn_steer and codex_goal when discovery fails and applies explicit false on success', () => {
    const failedLive = parseLocalLiveSnapshot({
      status: makeStatus(),
      statusResJson: { host_generation: 'gen-1', workspaces: [] },
      snapResJson: { sessions: [], cursor: 1 },
      discoverResOk: false,
      discoverResJson: null,
      modelsResJson: null,
      defaultRunnerId: 'runner-local-1',
    })!;

    const baseRunnersOnFail: Array<Record<string, unknown>> = [
      {
        runner_id: 'runner-local-1',
        online: true,
        codex_turn_steer: true,
        hello: {
          host_generation: 'gen-1',
          codex_turn_steer: true,
          capabilities: { codex_turn_steer: true },
          discovery: { codex_goal: true, candidates: [] },
        },
      },
    ];
    upsertLocalRunnerEntry({ baseRunners: baseRunnersOnFail, live: makeLight(), local: failedLive });
    const preservedRunner = baseRunnersOnFail[0]!;
    const preservedHello = preservedRunner.hello as Record<string, unknown>;
    const preservedCaps = preservedHello.capabilities as Record<string, unknown>;
    expect(preservedRunner.codex_turn_steer).toBe(true);
    expect(preservedHello.codex_turn_steer).toBe(true);
    expect(preservedCaps.codex_turn_steer).toBe(true);

    const preservedDiscovery = buildLocalDirectDiscovery(
      { codex_goal: true, candidates: [] },
      failedLive,
      [],
    );
    expect(preservedDiscovery.codex_goal).toBe(true);

    const explicitFalseLive = parseLocalLiveSnapshot({
      status: makeStatus(),
      statusResJson: { host_generation: 'gen-1', workspaces: [] },
      snapResJson: { sessions: [], cursor: 2 },
      discoverResOk: true,
      discoverResJson: { candidates: [], codex_goal: false, codex_turn_steer: false },
      modelsResJson: null,
      defaultRunnerId: 'runner-local-1',
    })!;

    const baseRunnersOnExplicitFalse: Array<Record<string, unknown>> = [
      {
        runner_id: 'runner-local-1',
        online: true,
        codex_turn_steer: true,
        hello: {
          host_generation: 'gen-1',
          codex_turn_steer: true,
          capabilities: { codex_turn_steer: true },
          discovery: { codex_goal: true, candidates: [] },
        },
      },
    ];
    upsertLocalRunnerEntry({
      baseRunners: baseRunnersOnExplicitFalse,
      live: makeLight(),
      local: explicitFalseLive,
    });
    const updatedRunner = baseRunnersOnExplicitFalse[0]!;
    const updatedHello = updatedRunner.hello as Record<string, unknown>;
    const updatedCaps = updatedHello.capabilities as Record<string, unknown>;
    expect(updatedRunner.codex_turn_steer).toBe(false);
    expect(updatedHello.codex_turn_steer).toBe(false);
    expect(updatedCaps.codex_turn_steer).toBe(false);

    const updatedDiscovery = buildLocalDirectDiscovery(
      { codex_goal: true, candidates: [] },
      explicitFalseLive,
      [],
    );
    expect(updatedDiscovery.codex_goal).toBe(false);
  });
});
