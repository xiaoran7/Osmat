/**
 * Regression tests for Cloud + Local remote session deduplication (`v279-session-dedup.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { LocalOsmatRunnerDirectClient } from '../src/local-runner-direct.js';
import { mergeDedupedRemoteSessions, mergeDiscoveryCandidates, mergeRunnerWorkspaces } from '../src/local-runner-merge.js';

describe('mergeDiscoveryCandidates', () => {
  it('merges case-variant provider_session_id rows into one entry while preserving workspace IDs and non-attachment titles', () => {
    const merged = mergeDiscoveryCandidates(
      [{
        provider_session_id: 'Codex_ABC',
        workspace_path: 'ws-alpha-0123456789abcdef',
        title: 'Cloud task title',
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_020_000,
      }],
      [{
        provider_session_id: ' codex_abc ',
        workspace_path: 'D:/work/alpha',
        title: '[附件 screenshot.png]',
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
      }],
      [],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.execution_state).toBe('running');
    expect(merged[0]?.title).toBe('Cloud task title');
    expect(merged[0]?.workspace_path).toBe('ws-alpha-0123456789abcdef');
    expect(merged[0]?.last_activity_at_ms).toBe(1_700_000_020_000);
  });

  it('allows newer or timestamp-omitting live local candidate state to update older cloud state', () => {
    const newerLocal = mergeDiscoveryCandidates(
      [{
        provider_session_id: 'Codex_ABC',
        title: 'Task',
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
      }],
      [{
        provider_session_id: 'codex_abc',
        title: 'Task',
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_030_000,
      }],
      [],
    );
    expect(newerLocal).toHaveLength(1);
    expect(newerLocal[0]?.execution_state).toBe('running');
    expect(newerLocal[0]?.last_activity_at_ms).toBe(1_700_000_030_000);

    const untimedLiveLocal = mergeDiscoveryCandidates(
      [{
        provider_session_id: 'Codex_DEF',
        title: 'Live Task',
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_040_000,
      }],
      [{
        provider_session_id: 'codex_def',
        title: 'Live Task',
        execution_state: 'running',
      }],
      [],
    );
    expect(untimedLiveLocal).toHaveLength(1);
    expect(untimedLiveLocal[0]?.execution_state).toBe('running');
    expect(untimedLiveLocal[0]?.last_activity_at_ms).toBe(1_700_000_040_000);
  });
});

describe('mergeDedupedRemoteSessions', () => {
  it('deduplicates Cloud + Local sessions sharing either hub_session_id or provider_session_id', () => {
    const cloudSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-cloud-1',
        provider_session_id: 'conv-abc',
        provider: 'antigravity',
        title: 'Verify AgentHub Dovet',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_000_000,
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-cloud-dup',
        provider_session_id: 'conv-abc',
        provider: 'antigravity',
        title: 'Verify AgentHub Dovet',
        control_connected: true,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_020_000,
      },
    ];
    const localSessions = [
      {
        hub_session_id: 'hub-local-3',
        provider_session_id: 'conv-abc',
        provider: 'antigravity',
        title: 'Verify AgentHub Dovet',
        control_connected: true,
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_050_000,
      },
    ];

    const merged = mergeDedupedRemoteSessions(
      cloudSessions,
      'dev_1',
      'gen-local',
      localSessions,
      new Map(),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.hub_session_id).toBe('hub-local-3');
    expect(merged[0]?.execution_state).toBe('running');
  });

  it('breaks priority ties by recency and prevents older local idle snapshots from overwriting newer cloud running state', () => {
    const cloudSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-cloud-older',
        provider_session_id: 'Codex_ABC',
        provider: 'codex',
        online: true,
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-1',
        last_activity_at_ms: 1_700_000_010_000,
        binding: {
          hub_session_id: 'hub-cloud-older',
          provider_session_id: 'Codex_ABC',
          control_connected: true,
          execution_state: 'running',
          current_turn_id: 'turn-1',
          last_activity_at_ms: 1_700_000_010_000,
        },
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-cloud-newer',
        provider_session_id: 'codex_abc',
        provider: 'codex',
        online: true,
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-2',
        last_activity_at_ms: 1_700_000_040_000,
        binding: {
          hub_session_id: 'hub-cloud-newer',
          provider_session_id: 'codex_abc',
          control_connected: true,
          execution_state: 'running',
          current_turn_id: 'turn-2',
          last_activity_at_ms: 1_700_000_040_000,
        },
      },
    ];
    const staleLocalSessions = [
      {
        hub_session_id: 'hub-local-stale',
        provider_session_id: 'codex_abc',
        provider: 'codex',
        control_connected: false,
        execution_state: 'idle',
        current_turn_id: null,
        last_activity_at_ms: 1_700_000_020_000,
      },
    ];

    const merged = mergeDedupedRemoteSessions(
      cloudSessions,
      'dev_1',
      'gen-local',
      staleLocalSessions,
      new Map(),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.execution_state).toBe('running');
    expect(merged[0]?.control_connected).toBe(true);
    expect(merged[0]?.current_turn_id).toBe('turn-2');
    expect((merged[0]?.binding as Record<string, unknown>)?.execution_state).toBe('running');
    expect((merged[0]?.binding as Record<string, unknown>)?.control_connected).toBe(true);
    expect((merged[0]?.binding as Record<string, unknown>)?.current_turn_id).toBe('turn-2');
  });

  it('allows live local snapshots omitting last_activity_at_ms to update older cloud state', () => {
    const cloudSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-cloud-1',
        provider_session_id: 'Codex_Live',
        provider: 'codex',
        online: true,
        control_connected: false,
        execution_state: 'idle',
        current_turn_id: null,
        last_activity_at_ms: 1_700_000_050_000,
        binding: {
          hub_session_id: 'hub-cloud-1',
          provider_session_id: 'Codex_Live',
          control_connected: false,
          execution_state: 'idle',
          current_turn_id: null,
          last_activity_at_ms: 1_700_000_050_000,
        },
      },
    ];
    const liveLocalWithoutTimestamp = [
      {
        hub_session_id: 'hub-local-live',
        provider_session_id: 'codex_live',
        provider: 'codex',
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-live-9',
      },
    ];

    const merged = mergeDedupedRemoteSessions(
      cloudSessions,
      'dev_1',
      'gen-local',
      liveLocalWithoutTimestamp,
      new Map(),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.execution_state).toBe('running');
    expect(merged[0]?.control_connected).toBe(true);
    expect(merged[0]?.current_turn_id).toBe('turn-live-9');
    expect(merged[0]?.last_activity_at_ms).toBe(1_700_000_050_000);
    expect((merged[0]?.binding as Record<string, unknown>)?.execution_state).toBe('running');
    expect((merged[0]?.binding as Record<string, unknown>)?.control_connected).toBe(true);
    expect((merged[0]?.binding as Record<string, unknown>)?.current_turn_id).toBe('turn-live-9');
  });

  it('preserves running controlled binding on cross-ID collision with newer idle live preview and syncs host_generation', () => {
    const cloudSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-cloud-running',
        provider_session_id: 'codex_thread_1',
        provider: 'codex',
        gateway_history: true,
        online: true,
        host_generation: 'gen-1',
        workspace_path: 'ws-proj-0123456789abcdef',
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-active-7',
        last_activity_at_ms: 1_700_000_010_000,
        binding: {
          hub_session_id: 'hub-cloud-running',
          provider_session_id: 'codex_thread_1',
          host_generation: 'gen-1',
          workspace_path: 'ws-proj-0123456789abcdef',
          control_connected: true,
          execution_state: 'running',
          current_turn_id: 'turn-active-7',
          last_activity_at_ms: 1_700_000_010_000,
        },
      },
    ];
    const idlePreviewLive = [
      {
        hub_session_id: 'hub-local-preview',
        provider_session_id: 'codex_thread_1',
        provider: 'codex',
        workspace_path: 'D:/work/proj',
        control_connected: false,
        execution_state: 'idle',
        current_turn_id: null,
        last_activity_at_ms: 1_700_000_090_000,
      },
    ];

    const merged = mergeDedupedRemoteSessions(
      cloudSessions,
      'dev_1',
      'gen-2',
      idlePreviewLive,
      new Map(),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.hub_session_id).toBe('hub-cloud-running');
    expect(merged[0]?.gateway_history).toBe(true);
    expect(merged[0]?.execution_state).toBe('running');
    expect(merged[0]?.control_connected).toBe(true);
    expect(merged[0]?.current_turn_id).toBe('turn-active-7');
    expect(merged[0]?.online).toBe(true);
    expect(merged[0]?.host_generation).toBe('gen-2');
    expect(merged[0]?.workspace_path).toBe('ws-proj-0123456789abcdef');
    expect(merged[0]?.last_activity_at_ms).toBe(1_700_000_090_000);
    const binding = merged[0]?.binding as Record<string, unknown>;
    expect(binding?.hub_session_id).toBe('hub-cloud-running');
    expect(binding?.execution_state).toBe('running');
    expect(binding?.control_connected).toBe(true);
    expect(binding?.current_turn_id).toBe('turn-active-7');
    expect(binding?.host_generation).toBe('gen-2');
    expect(binding?.last_activity_at_ms).toBe(1_700_000_090_000);
  });

  it('prevents hybrid identity when incomingStale is true on a cross-ID collision with equal priority', () => {
    const cloudSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-cloud-fresh',
        provider_session_id: 'codex_stale_col',
        provider: 'codex',
        gateway_history: true,
        online: true,
        host_generation: 'gen-1',
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-fresh',
        last_activity_at_ms: 1_700_000_080_000,
        binding: {
          hub_session_id: 'hub-cloud-fresh',
          provider_session_id: 'codex_stale_col',
          host_generation: 'gen-1',
          control_connected: true,
          execution_state: 'running',
          current_turn_id: 'turn-fresh',
          last_activity_at_ms: 1_700_000_080_000,
        },
      },
    ];
    const staleEqualPriorityLive = [
      {
        hub_session_id: 'hub-local-stale-id',
        provider_session_id: 'codex_stale_col',
        provider: 'codex',
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-old',
        last_activity_at_ms: 1_700_000_020_000,
      },
    ];

    const merged = mergeDedupedRemoteSessions(
      cloudSessions,
      'dev_1',
      'gen-2',
      staleEqualPriorityLive,
      new Map(),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.hub_session_id).toBe('hub-cloud-fresh');
    expect(merged[0]?.gateway_history).toBe(true);
    expect(merged[0]?.current_turn_id).toBe('turn-fresh');
    expect(merged[0]?.host_generation).toBe('gen-2');
    const binding = merged[0]?.binding as Record<string, unknown>;
    expect(binding?.hub_session_id).toBe('hub-cloud-fresh');
    expect(binding?.current_turn_id).toBe('turn-fresh');
    expect(binding?.host_generation).toBe('gen-2');
  });

  it('synchronizes nested binding.host_generation on rollover and preserves existing generation when liveHostGeneration is empty', () => {
    const cloudSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-same-1',
        provider_session_id: 'codex_gen_1',
        provider: 'codex',
        online: true,
        host_generation: 'gen-1',
        control_connected: true,
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_010_000,
        binding: {
          hub_session_id: 'hub-same-1',
          provider_session_id: 'codex_gen_1',
          host_generation: 'gen-1',
          control_connected: true,
          execution_state: 'running',
          last_activity_at_ms: 1_700_000_010_000,
        },
      },
    ];
    const liveSessions = [
      {
        hub_session_id: 'hub-same-1',
        provider_session_id: 'codex_gen_1',
        provider: 'codex',
        control_connected: true,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_050_000,
      },
      {
        hub_session_id: 'hub-prepend-new',
        provider_session_id: 'codex_gen_2',
        provider: 'codex',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_060_000,
      },
    ];

    const rolled = mergeDedupedRemoteSessions(cloudSessions, 'dev_1', 'gen-2', liveSessions, new Map());
    expect(rolled).toHaveLength(2);
    const prependedRow = rolled.find(s => s.hub_session_id === 'hub-prepend-new');
    const sameIdRow = rolled.find(s => s.hub_session_id === 'hub-same-1');
    expect(prependedRow?.host_generation).toBe('gen-2');
    expect((prependedRow?.binding as Record<string, unknown>)?.host_generation).toBe('gen-2');
    expect(sameIdRow?.execution_state).toBe('idle');
    expect(sameIdRow?.host_generation).toBe('gen-2');
    expect((sameIdRow?.binding as Record<string, unknown>)?.host_generation).toBe('gen-2');

    const emptyGenMerged = mergeDedupedRemoteSessions(cloudSessions, 'dev_1', '', [
      {
        hub_session_id: 'hub-same-1',
        provider_session_id: 'codex_gen_1',
        provider: 'codex',
        control_connected: true,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_050_000,
      },
    ], new Map());
    expect(emptyGenMerged).toHaveLength(1);
    expect(emptyGenMerged[0]?.host_generation).toBe('gen-1');
    expect((emptyGenMerged[0]?.binding as Record<string, unknown>)?.host_generation).toBe('gen-1');
  });

  it('allows legitimate newer local rebind with equal priority to take over hub_session_id and clear gateway_history', () => {
    const cloudSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-cloud-old',
        provider_session_id: 'codex_rebind_1',
        provider: 'codex',
        gateway_history: true,
        online: true,
        host_generation: 'gen-1',
        control_connected: true,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
        binding: {
          hub_session_id: 'hub-cloud-old',
          provider_session_id: 'codex_rebind_1',
          host_generation: 'gen-1',
          control_connected: true,
          execution_state: 'idle',
          last_activity_at_ms: 1_700_000_010_000,
        },
      },
    ];
    const reboundLive = [
      {
        hub_session_id: 'hub-local-rebound',
        provider_session_id: 'codex_rebind_1',
        provider: 'codex',
        control_connected: true,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_090_000,
      },
    ];

    const merged = mergeDedupedRemoteSessions(cloudSessions, 'dev_1', 'gen-2', reboundLive, new Map());
    expect(merged).toHaveLength(1);
    expect(merged[0]?.hub_session_id).toBe('hub-local-rebound');
    expect(merged[0]?.gateway_history).toBe(false);
    expect(merged[0]?.host_generation).toBe('gen-2');
    expect((merged[0]?.binding as Record<string, unknown>)?.host_generation).toBe('gen-2');
  });

  it('reconciles absent liveRunnerId cloud sessions to idle/disconnected while preserving history and leaving matched or other-runner rows untouched', () => {
    const cloudSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-absent-running',
        provider_session_id: 'codex_absent_1',
        provider: 'codex',
        gateway_history: true,
        workspace_path: 'ws-proj-0123456789abcdef',
        title: 'Released task',
        online: true,
        host_generation: 'gen-old',
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-stale-1',
        last_activity_at_ms: 1_700_000_030_000,
        binding: {
          hub_session_id: 'hub-absent-running',
          provider_session_id: 'codex_absent_1',
          workspace_path: 'ws-proj-0123456789abcdef',
          title: 'Released task',
          host_generation: 'gen-old',
          control_connected: true,
          execution_state: 'running',
          current_turn_id: 'turn-stale-1',
          last_activity_at_ms: 1_700_000_030_000,
        },
      },
      {
        runnerId: 'dev_1',
        hub_session_id: 'hub-absent-flat',
        provider_session_id: 'codex_absent_2',
        provider: 'codex',
        host_generation: 'gen-old',
        control_connected: true,
        execution_state: 'awaiting_permission',
        current_turn_id: 'turn-stale-2',
        last_activity_at_ms: 1_700_000_020_000,
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-matched-live',
        provider_session_id: 'codex_live_1',
        provider: 'codex',
        host_generation: 'gen-old',
        control_connected: false,
        execution_state: 'idle',
        current_turn_id: null,
        last_activity_at_ms: 1_700_000_010_000,
        binding: {
          hub_session_id: 'hub-matched-live',
          provider_session_id: 'codex_live_1',
          host_generation: 'gen-old',
          control_connected: false,
          execution_state: 'idle',
          current_turn_id: null,
          last_activity_at_ms: 1_700_000_010_000,
        },
      },
      {
        runner_id: 'dev_2',
        hub_session_id: 'hub-other-runner',
        provider_session_id: 'codex_other_1',
        provider: 'codex',
        host_generation: 'gen-other',
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-other',
        last_activity_at_ms: 1_700_000_040_000,
        binding: {
          hub_session_id: 'hub-other-runner',
          provider_session_id: 'codex_other_1',
          host_generation: 'gen-other',
          control_connected: true,
          execution_state: 'running',
          current_turn_id: 'turn-other',
          last_activity_at_ms: 1_700_000_040_000,
        },
      },
    ];
    const liveSessions = [
      {
        hub_session_id: 'hub-matched-live',
        provider_session_id: 'codex_live_1',
        provider: 'codex',
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-active',
        last_activity_at_ms: 1_700_000_080_000,
      },
    ];

    const merged = mergeDedupedRemoteSessions(cloudSessions, 'dev_1', 'gen-new', liveSessions, new Map());
    expect(merged).toHaveLength(4);

    const absent = merged.find(s => s.hub_session_id === 'hub-absent-running');
    expect(absent).toMatchObject({
      gateway_history: true,
      hub_session_id: 'hub-absent-running',
      workspace_path: 'ws-proj-0123456789abcdef',
      title: 'Released task',
      last_activity_at_ms: 1_700_000_030_000,
      execution_state: 'idle',
      control_connected: false,
      current_turn_id: null,
      host_generation: 'gen-new',
    });
    expect(absent?.binding).toMatchObject({
      hub_session_id: 'hub-absent-running',
      workspace_path: 'ws-proj-0123456789abcdef',
      title: 'Released task',
      last_activity_at_ms: 1_700_000_030_000,
      execution_state: 'idle',
      control_connected: false,
      current_turn_id: null,
      host_generation: 'gen-new',
    });

    const absentFlat = merged.find(s => s.hub_session_id === 'hub-absent-flat');
    expect(absentFlat).toMatchObject({
      execution_state: 'idle',
      control_connected: false,
      current_turn_id: null,
      host_generation: 'gen-new',
    });
    expect(absentFlat?.binding).toBeUndefined();

    const matched = merged.find(s => s.hub_session_id === 'hub-matched-live');
    expect(matched).toMatchObject({
      execution_state: 'running',
      control_connected: true,
      current_turn_id: 'turn-active',
      host_generation: 'gen-new',
    });

    const other = merged.find(s => s.hub_session_id === 'hub-other-runner');
    expect(other).toMatchObject({
      execution_state: 'running',
      control_connected: true,
      current_turn_id: 'turn-other',
      host_generation: 'gen-other',
    });
    expect(other?.binding).toMatchObject({
      execution_state: 'running',
      control_connected: true,
      current_turn_id: 'turn-other',
      host_generation: 'gen-other',
    });
  });

  it('skips absent-session reconciliation when liveRunnerId is empty', () => {
    const cloudSessions = [
      {
        runner_id: '',
        hub_session_id: 'hub-missing-rid',
        provider_session_id: 'codex_no_rid',
        host_generation: 'gen-old',
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-1',
        binding: {
          hub_session_id: 'hub-missing-rid',
          host_generation: 'gen-old',
          control_connected: true,
          execution_state: 'running',
          current_turn_id: 'turn-1',
        },
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-dev-1',
        provider_session_id: 'codex_dev_1',
        host_generation: 'gen-old',
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-2',
      },
    ];

    const merged = mergeDedupedRemoteSessions(cloudSessions, '', 'gen-new', [], new Map());
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({
      execution_state: 'running',
      control_connected: true,
      current_turn_id: 'turn-1',
      host_generation: 'gen-old',
    });
    expect(merged[0]?.binding).toMatchObject({
      execution_state: 'running',
      control_connected: true,
      current_turn_id: 'turn-1',
      host_generation: 'gen-old',
    });
    expect(merged[1]).toMatchObject({
      execution_state: 'running',
      control_connected: true,
      current_turn_id: 'turn-2',
      host_generation: 'gen-old',
    });

    const whitespaceOnly = mergeDedupedRemoteSessions(cloudSessions, '   ', 'gen-new', [], new Map());
    expect(whitespaceOnly[1]).toMatchObject({
      execution_state: 'running',
      control_connected: true,
      current_turn_id: 'turn-2',
      host_generation: 'gen-old',
    });
  });

  it('trims liveRunnerId consistently across live matching and absent-session reconciliation', () => {
    const cloudSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-live',
        provider_session_id: 'codex_live',
        execution_state: 'idle',
        control_connected: false,
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-absent',
        provider_session_id: 'codex_absent',
        execution_state: 'running',
        control_connected: true,
        current_turn_id: 'turn-stale',
        host_generation: 'gen-old',
      },
    ];
    const liveSessions = [
      {
        hub_session_id: 'hub-live',
        provider_session_id: 'codex_live',
        provider: 'codex',
        execution_state: 'running',
        control_connected: true,
        current_turn_id: 'turn-active',
      },
    ];

    const merged = mergeDedupedRemoteSessions(cloudSessions, '  dev_1  ', 'gen-new', liveSessions, new Map());
    expect(merged).toHaveLength(2);
    expect(merged.find(s => s.hub_session_id === 'hub-live')).toMatchObject({
      execution_state: 'running',
      control_connected: true,
      current_turn_id: 'turn-active',
      host_generation: 'gen-new',
    });
    expect(merged.find(s => s.hub_session_id === 'hub-absent')).toMatchObject({
      execution_state: 'idle',
      control_connected: false,
      current_turn_id: null,
      host_generation: 'gen-new',
    });
  });
});

describe('local-direct complete discovery & workspace merge', () => {
  it('drops deleted cloud candidates on complete empty discovery, keeps them on partial discovery, and merges local workspaces', async () => {
    let localPartial = false;
    const client = new LocalOsmatRunnerDirectClient({
      runnerSidecar: {
        getStatus: async () => ({ running: true, port: 4200, deviceId: 'dev_1', hostGeneration: 'gen-1' }),
        getCandidateLocalWebTokens: () => [],
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['runnerSidecar'],
      productStore: {
        getSettings: () => ({ defaultModelId: '' }),
        listSessionSummaries: () => [],
        getActiveRun: () => undefined,
      } as unknown as ConstructorParameters<typeof LocalOsmatRunnerDirectClient>[0]['productStore'],
      fetchImpl: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === '/api/status') {
          return Response.json({ result: { host_generation: 'gen-1', workspaces: ['D:/work/alpha', 'D:/work/new'] } });
        }
        if (path === '/api/snapshot') return Response.json({ result: { cursor: 1, sessions: [] } });
        if (path === '/api/discover') {
          return Response.json({ result: { candidates: [], has_more: localPartial, truncated: false, available_agents: [] } });
        }
        return Response.json({});
      },
    });
    const cloudWs = 'ws-alpha-0123456789abcdef';
    const cloudHelloBody = {
      ok: true,
      hello: {
        workspaces: [cloudWs],
        workspace_labels: { [cloudWs]: 'D:\\work\\alpha\\' },
        discovery: { candidates: [{ provider: 'codex', provider_session_id: 'deleted-1', title: 'Deleted', last_activity_at_ms: 1000 }] },
      },
    };
    const completeHello = await client.enrichRemoteRunnerHelloResponse('dev_1', 200, cloudHelloBody, []);
    const completeObj = completeHello.body.hello as Record<string, unknown>;
    expect((completeObj.discovery as Record<string, unknown>).candidates).toEqual([]);
    expect(completeObj.workspaces).toHaveLength(2);
    expect((completeObj.workspaces as string[])[0]).toBe(cloudWs);
    const sessionsRes = await client.enrichRemoteSessionsResponse(200, {
      ok: true,
      runners: [{ runner_id: 'dev_1', online: true, hello: { workspaces: [cloudWs], workspace_labels: { [cloudWs]: 'D:\\work\\alpha\\' } } }],
      sessions: [],
    }, 'catalog');
    const runnerHello = ((sessionsRes.body.runners as Array<Record<string, unknown>>)[0]!.hello) as Record<string, unknown>;
    expect(runnerHello.workspaces).toHaveLength(2);
    expect((runnerHello.workspaces as string[])[0]).toBe(cloudWs);
    localPartial = true;
    client.invalidateAccountCaches();
    const partialHello = await client.enrichRemoteRunnerHelloResponse('dev_1', 200, cloudHelloBody, []);
    expect(((partialHello.body.hello as Record<string, unknown>).discovery as Record<string, unknown>).candidates).toHaveLength(1);
  });

  it('retains cloud metadata for surviving IDs when localComplete=true and deduplicates canonical workspace paths', () => {
    const cloud = [
      { provider_session_id: 'Codex_Keep', workspace_path: 'ws-alpha-0123456789abcdef', title: 'Keep', last_activity_at_ms: 2000 },
      { provider_session_id: 'deleted-1', title: 'Deleted', last_activity_at_ms: 1000 },
    ];
    const local = [{ provider_session_id: 'codex_keep', workspace_path: 'D:/work/alpha', last_activity_at_ms: 1500 }];
    const complete = mergeDiscoveryCandidates(cloud, local, [], new Map(), true);
    expect(complete).toHaveLength(1);
    expect(complete[0]).toMatchObject({ provider_session_id: 'Codex_Keep', workspace_path: 'ws-alpha-0123456789abcdef', title: 'Keep' });
    expect(mergeDiscoveryCandidates(cloud, local, [], new Map(), false)).toHaveLength(2);
    const ws = mergeRunnerWorkspaces(
      ['ws-alpha-0123456789abcdef'],
      { 'ws-alpha-0123456789abcdef': 'D:\\work\\alpha\\' },
      ['ws-alpha-fedcba9876543210', 'ws-new-1111111111111111'],
      { 'ws-alpha-fedcba9876543210': 'd:/work/alpha', 'ws-new-1111111111111111': 'D:/work/new' },
    );
    expect(ws.workspaces).toEqual(['ws-alpha-0123456789abcdef', 'ws-new-1111111111111111']);
    expect(ws.workspaceLabels).toEqual({ 'ws-alpha-0123456789abcdef': 'D:\\work\\alpha\\', 'ws-new-1111111111111111': 'D:/work/new' });
  });
});
