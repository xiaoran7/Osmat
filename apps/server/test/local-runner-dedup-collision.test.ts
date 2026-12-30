/**
 * Regression tests for collapsing dual-index (`hubKey` + `provKey`) collisions
 * in `mergeDedupedRemoteSessions` (`local-runner-dedup-collision.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import { mergeDedupedRemoteSessions } from '../src/local-runner-merge.js';
import { collapseDedupedSessionSlot } from '../src/local-runner-session-dedup.js';

describe('collapseDedupedSessionSlot', () => {
  it('tombstones positive and negative slots and re-points all matching map keys', () => {
    const merged: Array<Record<string, unknown> | null> = [{ id: 'm0' }, { id: 'm1' }];
    const prepended: Array<Record<string, unknown> | null> = [{ id: 'p0' }, { id: 'p1' }];
    const byHub = new Map<string, number>([
      ['r::h0', 0],
      ['r::h0-alias', 0],
      ['r::h1', 1],
      ['r::p0', -1],
      ['r::p1', -2],
    ]);
    const byProv = new Map<string, number>([
      ['r::prov0', 0],
      ['r::prov-p0', -1],
    ]);

    collapseDedupedSessionSlot(merged, prepended, byHub, byProv, 0, 1);
    expect(merged[0]).toBeNull();
    expect(merged[1]).toEqual({ id: 'm1' });
    expect(byHub.get('r::h0')).toBe(1);
    expect(byHub.get('r::h0-alias')).toBe(1);
    expect(byProv.get('r::prov0')).toBe(1);

    collapseDedupedSessionSlot(merged, prepended, byHub, byProv, -1, -2);
    expect(prepended[0]).toBeNull();
    expect(prepended[1]).toEqual({ id: 'p1' });
    expect(byHub.get('r::p0')).toBe(-2);
    expect(byProv.get('r::prov-p0')).toBe(-2);

    // No-op when droppedIdx === survivingIdx
    collapseDedupedSessionSlot(merged, prepended, byHub, byProv, 1, 1);
    expect(merged[1]).toEqual({ id: 'm1' });
  });
});

describe('mergeDedupedRemoteSessions dual-index collisions', () => {
  it('collapses liveSessions re-bind collisions into one row and re-points the dropped hub key', () => {
    const baseSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-old',
        provider_session_id: 'codex-thread-1',
        provider: 'codex',
        online: true,
        control_connected: false,
        execution_state: 'idle',
        host_generation: 'gen-1',
        last_activity_at_ms: 1_700_000_010_000,
        binding: {
          hub_session_id: 'hub-old',
          provider_session_id: 'codex-thread-1',
          control_connected: false,
          execution_state: 'idle',
          host_generation: 'gen-1',
          last_activity_at_ms: 1_700_000_010_000,
        },
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-new',
        provider: 'codex',
        gateway_history: true,
        online: true,
        control_connected: false,
        execution_state: 'idle',
        host_generation: 'gen-1',
        last_activity_at_ms: 1_700_000_020_000,
        binding: {
          hub_session_id: 'hub-new',
          title: 'Re-bound Codex Task',
          control_connected: false,
          execution_state: 'idle',
          host_generation: 'gen-1',
          last_activity_at_ms: 1_700_000_020_000,
        },
      },
    ];

    const liveSessions = [
      {
        hub_session_id: 'hub-new',
        provider_session_id: 'codex-thread-1',
        provider: 'codex',
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-live-1',
        last_activity_at_ms: 1_700_000_050_000,
      },
      // Subsequent live snapshot referencing the dropped hub-old must resolve to the surviving slot, not null.
      {
        hub_session_id: 'hub-old',
        provider_session_id: 'codex-thread-1',
        provider: 'codex',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_015_000,
      },
    ];

    const merged = mergeDedupedRemoteSessions(
      baseSessions,
      'dev_1',
      'gen-1',
      liveSessions,
      new Map(),
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]?.hub_session_id).toBe('hub-new');
    expect((merged[0]?.binding as Record<string, unknown>)?.provider_session_id).toBe('codex-thread-1');
    expect((merged[0]?.binding as Record<string, unknown>)?.title).toBe('Re-bound Codex Task');
    expect(merged[0]?.gateway_history).toBe(true);
    expect(merged[0]?.execution_state).toBe('running');
    expect(merged[0]?.control_connected).toBe(true);
    expect(merged[0]?.last_activity_at_ms).toBe(1_700_000_050_000);
  });

  it('collapses baseSessions three-row collisions regardless of which existing slot wins', () => {
    // Case 1: provIdx (row 0) has higher priority than hubIdx (row 1), and incoming row 2 is lower than row 0.
    const provWinsBase = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-1',
        provider_session_id: 'codex-thread-1',
        provider: 'codex',
        online: true,
        control_connected: true,
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_050_000,
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-2',
        provider: 'codex',
        online: true,
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-2',
        provider_session_id: 'codex-thread-1',
        provider: 'codex',
        online: true,
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_020_000,
      },
      // Follow-up row matching the dropped hub-2 key should still collapse into the surviving slot.
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-2',
        provider: 'codex',
        online: true,
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_025_000,
      },
    ];

    const mergedProvWins = mergeDedupedRemoteSessions(provWinsBase, 'other_runner', 'gen-1', [], new Map());
    expect(mergedProvWins).toHaveLength(1);
    expect(mergedProvWins[0]?.hub_session_id).toBe('hub-1');
    expect(mergedProvWins[0]?.execution_state).toBe('running');

    // Case 2: hubIdx (row 1) beats provIdx (row 0), and incoming row 2 beats row 1.
    const hubWinsThenReplaced = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-1',
        provider_session_id: 'codex-thread-1',
        provider: 'codex',
        online: true,
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-2',
        provider: 'codex',
        online: true,
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_030_000,
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-2',
        provider_session_id: 'codex-thread-1',
        provider: 'codex',
        online: true,
        control_connected: true,
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_060_000,
      },
    ];

    const mergedHubWins = mergeDedupedRemoteSessions(hubWinsThenReplaced, 'other_runner', 'gen-1', [], new Map());
    expect(mergedHubWins).toHaveLength(1);
    expect(mergedHubWins[0]?.hub_session_id).toBe('hub-2');
    expect(mergedHubWins[0]?.execution_state).toBe('running');
    expect(mergedHubWins[0]?.last_activity_at_ms).toBe(1_700_000_060_000);
  });

  it('keeps fresher provIdx and drops hubIdx when liveSessions binding is stale, while honoring host_generation fencing', () => {
    const baseSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-fresh',
        provider_session_id: 'codex-thread-1',
        provider: 'codex',
        online: true,
        control_connected: true,
        execution_state: 'running',
        host_generation: 'gen-1',
        last_activity_at_ms: 1_700_000_090_000,
        binding: {
          hub_session_id: 'hub-fresh',
          provider_session_id: 'codex-thread-1',
          control_connected: true,
          execution_state: 'running',
          host_generation: 'gen-1',
          last_activity_at_ms: 1_700_000_090_000,
        },
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-stale',
        provider: 'codex',
        online: true,
        control_connected: false,
        execution_state: 'idle',
        host_generation: 'gen-1',
        last_activity_at_ms: 1_700_000_010_000,
        binding: {
          hub_session_id: 'hub-stale',
          control_connected: false,
          execution_state: 'idle',
          host_generation: 'gen-1',
          last_activity_at_ms: 1_700_000_010_000,
        },
      },
    ];

    const staleLive = [
      {
        hub_session_id: 'hub-stale',
        provider_session_id: 'codex-thread-1',
        provider: 'codex',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_020_000,
      },
    ];

    // Same host_generation -> fresher provIdx wins and hubIdx is collapsed into provIdx.
    const sameGenMerged = mergeDedupedRemoteSessions(baseSessions, 'dev_1', 'gen-1', staleLive, new Map());
    expect(sameGenMerged).toHaveLength(1);
    expect(sameGenMerged[0]?.hub_session_id).toBe('hub-fresh');
    expect(sameGenMerged[0]?.execution_state).toBe('running');
    expect(sameGenMerged[0]?.control_connected).toBe(true);
    expect(sameGenMerged[0]?.last_activity_at_ms).toBe(1_700_000_090_000);

    // Newer live host_generation -> stale gen-1 provIdx is fenced out and incoming live binding wins.
    const newerGenMerged = mergeDedupedRemoteSessions(baseSessions, 'dev_1', 'gen-2', staleLive, new Map());
    expect(newerGenMerged).toHaveLength(1);
    expect(newerGenMerged[0]?.hub_session_id).toBe('hub-stale');
    expect(newerGenMerged[0]?.host_generation).toBe('gen-2');
    expect(newerGenMerged[0]?.execution_state).toBe('idle');
  });

  it('collapses negative-index prepended collisions (prepended-vs-prepended and prepended-vs-merged)', () => {
    // Prepended vs prepended: incoming fresher binding collapses -1 into -2.
    const liveOnlyRebind = [
      {
        hub_session_id: 'hub-prep-1',
        provider_session_id: 'codex-thread-prep',
        provider: 'codex',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
      },
      {
        hub_session_id: 'hub-prep-2',
        provider: 'codex',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_015_000,
      },
      {
        hub_session_id: 'hub-prep-2',
        provider_session_id: 'codex-thread-prep',
        provider: 'codex',
        control_connected: true,
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_040_000,
      },
    ];

    const prepMerged = mergeDedupedRemoteSessions([], 'dev_1', 'gen-1', liveOnlyRebind, new Map());
    expect(prepMerged).toHaveLength(1);
    expect(prepMerged[0]?.hub_session_id).toBe('hub-prep-2');
    expect(prepMerged[0]?.execution_state).toBe('running');
    expect(prepMerged[0]?.control_connected).toBe(true);

    // Prepended (hubIdx = -1) vs merged (provIdx = 0): fresher merged provIdx wins and tombstones prepended[0].
    const baseWithFreshProv = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-base-fresh',
        provider_session_id: 'codex-thread-mix',
        provider: 'codex',
        online: true,
        control_connected: true,
        execution_state: 'running',
        host_generation: 'gen-1',
        last_activity_at_ms: 1_700_000_080_000,
        binding: {
          hub_session_id: 'hub-base-fresh',
          provider_session_id: 'codex-thread-mix',
          control_connected: true,
          execution_state: 'running',
          host_generation: 'gen-1',
          last_activity_at_ms: 1_700_000_080_000,
        },
      },
    ];
    const liveWithPrependedStale = [
      {
        hub_session_id: 'hub-prep-stale',
        provider: 'codex',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
      },
      {
        hub_session_id: 'hub-prep-stale',
        provider_session_id: 'codex-thread-mix',
        provider: 'codex',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_020_000,
      },
    ];

    const mixedMerged = mergeDedupedRemoteSessions(
      baseWithFreshProv,
      'dev_1',
      'gen-1',
      liveWithPrependedStale,
      new Map(),
    );
    expect(mixedMerged).toHaveLength(1);
    expect(mixedMerged[0]?.hub_session_id).toBe('hub-base-fresh');
    expect(mixedMerged[0]?.execution_state).toBe('running');
    expect(mixedMerged[0]?.control_connected).toBe(true);
  });

  it('keeps fresher running hubIdx over older idle provIdx when incoming binding is stale, while fencing stale-gen hubIdx', () => {
    const baseSameGen = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-old',
        provider_session_id: 'codex-thread-live',
        provider: 'codex',
        online: true,
        control_connected: false,
        execution_state: 'idle',
        host_generation: 'gen-1',
        last_activity_at_ms: 2_000,
        binding: {
          hub_session_id: 'hub-old',
          provider_session_id: 'codex-thread-live',
          control_connected: false,
          execution_state: 'idle',
          host_generation: 'gen-1',
          last_activity_at_ms: 2_000,
        },
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-live',
        provider: 'codex',
        online: true,
        control_connected: true,
        execution_state: 'running',
        current_turn_id: 'turn-live-9',
        host_generation: 'gen-1',
        last_activity_at_ms: 9_000,
        binding: {
          hub_session_id: 'hub-live',
          control_connected: true,
          execution_state: 'running',
          current_turn_id: 'turn-live-9',
          host_generation: 'gen-1',
          last_activity_at_ms: 9_000,
        },
      },
    ];

    const staleIncoming = [
      {
        hub_session_id: 'hub-live',
        provider_session_id: 'codex-thread-live',
        provider: 'codex',
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_000,
      },
    ];

    const mergedSameGen = mergeDedupedRemoteSessions(baseSameGen, 'dev_1', 'gen-1', staleIncoming, new Map());
    expect(mergedSameGen).toHaveLength(1);
    expect(mergedSameGen[0]?.hub_session_id).toBe('hub-live');
    expect(mergedSameGen[0]?.execution_state).toBe('running');
    expect(mergedSameGen[0]?.control_connected).toBe(true);
    expect(mergedSameGen[0]?.current_turn_id).toBe('turn-live-9');
    expect(mergedSameGen[0]?.last_activity_at_ms).toBe(9_000);
    expect((mergedSameGen[0]?.binding as Record<string, unknown>)?.provider_session_id).toBe('codex-thread-live');

    // Host-generation fencing: stale-gen hubIdx (gen-1) must lose to live-gen provIdx (gen-2).
    const baseStaleHubGen = [
      {
        ...baseSameGen[0]!,
        host_generation: 'gen-2',
        binding: { ...baseSameGen[0]!.binding, host_generation: 'gen-2' },
      },
      baseSameGen[1]!,
    ];

    const mergedGenFenced = mergeDedupedRemoteSessions(baseStaleHubGen, 'dev_1', 'gen-2', staleIncoming, new Map());
    expect(mergedGenFenced).toHaveLength(1);
    expect(mergedGenFenced[0]?.hub_session_id).toBe('hub-old');
    expect(mergedGenFenced[0]?.host_generation).toBe('gen-2');
    expect(mergedGenFenced[0]?.execution_state).toBe('idle');
  });

  it('registers provKey alias from a losing base row so a subsequent alias-only row collapses into the active slot', () => {
    const baseSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-1',
        provider: 'codex',
        online: true,
        control_connected: true,
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_050_000,
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-1',
        provider_session_id: 'codex-1',
        provider: 'codex',
        online: true,
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_020_000,
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-2',
        provider_session_id: 'codex-1',
        provider: 'codex',
        online: true,
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
      },
    ];

    const merged = mergeDedupedRemoteSessions(baseSessions, 'other_runner', 'gen-1', [], new Map());
    expect(merged).toHaveLength(1);
    expect(merged[0]?.hub_session_id).toBe('hub-1');
    expect(merged[0]?.execution_state).toBe('running');
    expect(merged[0]?.control_connected).toBe(true);
    expect(merged[0]?.last_activity_at_ms).toBe(1_700_000_050_000);
  });

  it('registers alternate hubKey alias from a losing base row matched on provKey so a later hubKey-only row collapses', () => {
    const baseSessions = [
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-1',
        provider_session_id: 'codex-1',
        provider: 'codex',
        online: true,
        control_connected: true,
        execution_state: 'running',
        last_activity_at_ms: 1_700_000_050_000,
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-2',
        provider_session_id: 'codex-1',
        provider: 'codex',
        online: true,
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_020_000,
      },
      {
        runner_id: 'dev_1',
        hub_session_id: 'hub-2',
        provider: 'codex',
        online: true,
        control_connected: false,
        execution_state: 'idle',
        last_activity_at_ms: 1_700_000_010_000,
      },
    ];

    const merged = mergeDedupedRemoteSessions(baseSessions, 'other_runner', 'gen-1', [], new Map());
    expect(merged).toHaveLength(1);
    expect(merged[0]?.hub_session_id).toBe('hub-1');
    expect(merged[0]?.execution_state).toBe('running');
    expect(merged[0]?.control_connected).toBe(true);
    expect(merged[0]?.last_activity_at_ms).toBe(1_700_000_050_000);
  });
});
