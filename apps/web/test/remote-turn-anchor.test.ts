import { beforeEach, describe, expect, it } from 'vitest';
import {
  REMOTE_TURN_EMPTY_KEY_FLICKER_GRACE_MS,
  resetRemoteTurnStartAnchorsForTest,
  resolveAnchoredRemoteTurnStart,
  setRemoteTurnAnchorObserved,
} from '../src/lib/liveTurnProgress';

describe('resolveAnchoredRemoteTurnStart waiting pauses, revisits, and empty-key flickers', () => {
  beforeEach(() => {
    resetRemoteTurnStartAnchorsForTest();
  });

  it('preserves startedAtMs across approval or input waiting pauses longer than 5s', () => {
    const scope = 'ws-a::hub-wait';

    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', true, 10_000, 10_000)).toBe(10_000);
    // Enter awaiting_permission / awaiting_input
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', false, 15_000, 15_000, { isWaiting: true })).toBeNull();
    // Repeated renders while still waiting over 20s later
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', false, 15_000, 35_000, { isWaiting: true })).toBeNull();
    // Resume running with matching turnKey after 45s waiting pause
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', true, 55_000, 55_000, { isWaiting: false })).toBe(10_000);

    // Also preserves across waiting pause when resumed with an empty turnKey
    expect(resolveAnchoredRemoteTurnStart(scope, '', false, 60_000, 60_000, { isWaiting: true })).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scope, '', true, 90_000, 90_000, { isWaiting: false })).toBe(10_000);
  });

  it('does not reuse prior startedAtMs when a brand-new non-empty turnKey arrives after waiting', () => {
    const scope = 'ws-a::hub-wait-new-turn';

    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', true, 10_000, 10_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', false, 15_000, 15_000, { isWaiting: true })).toBeNull();
    // Strictly newer activityMs on turn-2 honors turn-2's recent activity rather than turn-1's 10_000 or resetting to 0s
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-2', true, 20_000, 45_000, { isWaiting: false })).toBe(20_000);

    // Stale/equal activityMs on waiting -> new turn still falls back cleanly to nowMs
    const scopeStale = 'ws-a::hub-wait-new-turn-stale';
    expect(resolveAnchoredRemoteTurnStart(scopeStale, 'turn-1', true, 10_000, 10_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scopeStale, 'turn-1', false, 15_000, 15_000, { isWaiting: true })).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scopeStale, 'turn-2', true, 15_000, 45_000, { isWaiting: false })).toBe(45_000);
  });

  it('preserves startedAtMs when an empty-turnKey turn pauses for approval and resumes with a populated turnKey', () => {
    const scope = 'ws-a::hub-wait-empty-prev-key';
    const initialAnchor = 1_700_000_000_000;

    expect(resolveAnchoredRemoteTurnStart(scope, '', true, initialAnchor, initialAnchor)).toBe(initialAnchor);
    expect(
      resolveAnchoredRemoteTurnStart(scope, '', false, initialAnchor + 20_000, initialAnchor + 20_000, { isWaiting: true }),
    ).toBeNull();
    // Resuming 50s after initial anchor with a newly assigned turnKey must keep original startedAtMs (0ms lost)
    expect(
      resolveAnchoredRemoteTurnStart(scope, 'turn-after-approval', true, initialAnchor + 50_000, initialAnchor + 50_000, {
        isWaiting: false,
      }),
    ).toBe(initialAnchor);

    // Once turnKey is locked to 'turn-after-approval', a subsequent different non-empty turnKey after waiting anchors to its newer activityMs
    expect(
      resolveAnchoredRemoteTurnStart(scope, 'turn-after-approval', false, initialAnchor + 55_000, initialAnchor + 55_000, {
        isWaiting: true,
      }),
    ).toBeNull();
    expect(
      resolveAnchoredRemoteTurnStart(scope, 'turn-next', true, initialAnchor + 60_000, initialAnchor + 65_000, {
        isWaiting: false,
      }),
    ).toBe(initialAnchor + 60_000);
  });

  it('honors newer same-host lastActivityAtMs on background revisit after idle, but falls back safely on stale, null, or future timestamps', () => {
    const scope = 'ws-a::hub-revisit';

    // Session observed idle at remote activity 10_000
    expect(resolveAnchoredRemoteTurnStart(scope, '', false, 10_000, 12_000)).toBeNull();
    // Revisit later when a background turn has been active since 40_000 (strictly newer than 10_000)
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-bg', true, 40_000, 70_000)).toBe(40_000);

    // Idle with null fallbackLastActivityMs (e.g. session disappeared in useAppNotifications) falls back to nowMs
    const scopeNull = 'ws-a::hub-null-idle';
    expect(resolveAnchoredRemoteTurnStart(scopeNull, 'turn-1', true, 10_000, 10_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scopeNull, 'turn-1', false, null, 20_000)).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scopeNull, 'turn-2', true, 30_000, 50_000)).toBe(50_000);

    // Remote workstation clock ahead of client clock (nowMs - fallbackLastActivityMs < 0) falls back to nowMs
    const scopeAhead = 'ws-a::hub-clock-ahead';
    expect(resolveAnchoredRemoteTurnStart(scopeAhead, '', false, 10_000, 12_000)).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scopeAhead, 'turn-ahead', true, 80_000, 70_000)).toBe(70_000);
  });

  it('recovers from sub-second empty-key flickers while rejecting gaps past grace and non-empty to empty transitions', () => {
    const scope = 'ws-a::hub-empty-key';

    // Both prev.turnKey and turnKey empty: 500ms flicker preserves startedAtMs
    expect(resolveAnchoredRemoteTurnStart(scope, '', true, 10_000, 10_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scope, '', false, 10_000, 20_000)).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scope, '', true, 10_000, 20_500)).toBe(10_000);

    // Past REMOTE_TURN_EMPTY_KEY_FLICKER_GRACE_MS: resets to nowMs
    expect(resolveAnchoredRemoteTurnStart(scope, '', false, 10_000, 30_000)).toBeNull();
    expect(
      resolveAnchoredRemoteTurnStart(scope, '', true, 10_000, 30_000 + REMOTE_TURN_EMPTY_KEY_FLICKER_GRACE_MS + 1),
    ).toBe(30_000 + REMOTE_TURN_EMPTY_KEY_FLICKER_GRACE_MS + 1);

    // Non-empty prev.turnKey followed by empty turnKey still rejects recovery even within 500ms
    const scopeNonEmpty = 'ws-a::hub-non-empty-to-empty';
    expect(resolveAnchoredRemoteTurnStart(scopeNonEmpty, 'turn-1', true, 10_000, 10_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scopeNonEmpty, '', false, 10_000, 20_000)).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scopeNonEmpty, '', true, 10_000, 20_500)).toBe(20_500);
  });

  it('anchors direct turn-1 to turn-2 switches to nowMs instead of reusing stale activityMs', () => {
    const scope = 'ws-a::hub-direct-switch';

    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', true, 1_000_000, 1_010_000)).toBe(1_000_000);
    // Direct running -> running switch with a new non-empty turnKey must anchor to nowMs
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-2', true, 1_000_000, 1_045_000)).toBe(1_045_000);
    // Subsequent renders for turn-2 keep the anchored start
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-2', true, 1_050_000, 1_060_000)).toBe(1_045_000);
  });

  it('seeds first-observed waiting anchors from recent activityMs and falls back to nowMs on stale, null, future, or new turnKey', () => {
    // Recent activityMs on first-observed waiting is preserved on resume
    const scopeRecent = 'ws-a::hub-wait-first-recent';
    expect(resolveAnchoredRemoteTurnStart(scopeRecent, 'turn-1', false, 2_000_000, 2_020_000, { isWaiting: true })).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scopeRecent, 'turn-1', false, 2_000_000, 2_035_000, { isWaiting: true })).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scopeRecent, 'turn-1', true, 2_045_000, 2_045_000, { isWaiting: false })).toBe(2_000_000);

    // Idle -> waiting with strictly newer recent activityMs also seeds and preserves on resume
    const scopeIdleToWait = 'ws-a::hub-idle-to-wait';
    expect(resolveAnchoredRemoteTurnStart(scopeIdleToWait, '', false, 2_000_000, 2_005_000)).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scopeIdleToWait, 'turn-bg', false, 2_015_000, 2_020_000, { isWaiting: true })).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scopeIdleToWait, 'turn-bg', true, 2_040_000, 2_040_000, { isWaiting: false })).toBe(2_015_000);

    // Stale (>= 1h) activityMs on first-observed waiting falls back to nowMs on resume
    const scopeStale = 'ws-a::hub-wait-first-stale';
    expect(
      resolveAnchoredRemoteTurnStart(scopeStale, 'turn-1', false, 1_000_000, 1_000_000 + 3_600_000, { isWaiting: true }),
    ).toBeNull();
    expect(
      resolveAnchoredRemoteTurnStart(scopeStale, 'turn-1', true, 1_000_000, 1_000_000 + 3_610_000, { isWaiting: false }),
    ).toBe(1_000_000 + 3_610_000);

    // Null activityMs on first-observed waiting falls back to nowMs on resume
    const scopeNull = 'ws-a::hub-wait-first-null';
    expect(resolveAnchoredRemoteTurnStart(scopeNull, 'turn-1', false, null, 2_020_000, { isWaiting: true })).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scopeNull, 'turn-1', true, 2_030_000, 2_045_000, { isWaiting: false })).toBe(2_045_000);

    // Future activityMs (> nowMs) on first-observed waiting falls back to nowMs on resume
    const scopeFuture = 'ws-a::hub-wait-first-future';
    expect(resolveAnchoredRemoteTurnStart(scopeFuture, 'turn-1', false, 2_050_000, 2_020_000, { isWaiting: true })).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scopeFuture, 'turn-1', true, 2_030_000, 2_045_000, { isWaiting: false })).toBe(2_045_000);

    // Different non-empty turnKey after first-observed waiting honors strictly newer activityMs (and falls back on equal/older)
    const scopeDifferentKey = 'ws-a::hub-wait-first-new-key';
    expect(
      resolveAnchoredRemoteTurnStart(scopeDifferentKey, 'turn-1', false, 2_000_000, 2_020_000, { isWaiting: true }),
    ).toBeNull();
    expect(
      resolveAnchoredRemoteTurnStart(scopeDifferentKey, 'turn-2', true, 2_030_000, 2_045_000, { isWaiting: false }),
    ).toBe(2_030_000);

    const scopeDifferentKeyStale = 'ws-a::hub-wait-first-new-key-stale';
    expect(
      resolveAnchoredRemoteTurnStart(scopeDifferentKeyStale, 'turn-1', false, 2_000_000, 2_020_000, { isWaiting: true }),
    ).toBeNull();
    expect(
      resolveAnchoredRemoteTurnStart(scopeDifferentKeyStale, 'turn-2', true, 2_000_000, 2_045_000, { isWaiting: false }),
    ).toBe(2_045_000);
  });

  it('recovers empty-to-populated idle flickers within grace and locks the populated turnKey', () => {
    const scope = 'ws-a::hub-empty-to-populated';

    expect(resolveAnchoredRemoteTurnStart(scope, '', true, 10_000, 10_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scope, '', false, 10_000, 20_000)).toBeNull();
    // Populated turnKey within grace preserves startedAtMs and records turn-1
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', true, 10_000, 20_500)).toBe(10_000);

    // Once turn-1 is locked, a direct switch to turn-2 resets to nowMs
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-2', true, 10_000, 25_000)).toBe(25_000);

    // Empty-to-populated past grace resets to nowMs
    const scopePastGrace = 'ws-a::hub-empty-to-populated-past-grace';
    expect(resolveAnchoredRemoteTurnStart(scopePastGrace, '', true, 10_000, 10_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scopePastGrace, '', false, 10_000, 20_000)).toBeNull();
    expect(
      resolveAnchoredRemoteTurnStart(scopePastGrace, 'turn-1', true, 10_000, 20_000 + REMOTE_TURN_EMPTY_KEY_FLICKER_GRACE_MS + 1),
    ).toBe(20_000 + REMOTE_TURN_EMPTY_KEY_FLICKER_GRACE_MS + 1);
  });

  it('preserves elapsed start time on A->B->A back-to-back turn switches with strictly newer activityMs', () => {
    const scope = 'ws-a::hub-back-to-back';

    // turn-1 starts and advances its mid-turn remote activity watermark to 15_000
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', true, 10_000, 10_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', true, 15_000, 18_000)).toBe(10_000);

    // User switches away and returns while turn-1 finished and turn-2 has been running since 20_000
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-2', true, 20_000, 45_000)).toBe(20_000);
    // Subsequent renders for turn-2 keep the preserved anchor
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-2', true, 48_000, 50_000)).toBe(20_000);
  });

  it('preserves recent activityMs when first running turn follows an initial null-activity idle observation', () => {
    const scope = 'ws-a::hub-initial-null-idle';

    // Initial idle observation without remote activity timestamp (startedAtMs === 0, lastIdleActivityMs === null)
    expect(resolveAnchoredRemoteTurnStart(scope, '', false, null, 10_000)).toBeNull();
    // First running turn arrives with recent remote activityMs = 20_000 at nowMs = 50_000
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', true, 20_000, 50_000)).toBe(20_000);
    // Subsequent ticks keep the anchored start
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', true, 52_000, 55_000)).toBe(20_000);
  });

  it('falls back to nowMs on stale/equal activityMs direct switches, future clock skew, and running-to-null-idle disappearances', () => {
    // Direct turn switch with older or equal activityMs relative to monotonic watermark falls back to nowMs
    const scopeStaleSwitch = 'ws-a::hub-switch-stale-or-equal';
    expect(resolveAnchoredRemoteTurnStart(scopeStaleSwitch, 'turn-1', true, 10_000, 10_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scopeStaleSwitch, 'turn-1', true, 18_000, 20_000)).toBe(10_000);
    // Equal to lastObservedActivityMs (18_000) -> falls back to nowMs
    expect(resolveAnchoredRemoteTurnStart(scopeStaleSwitch, 'turn-2', true, 18_000, 35_000)).toBe(35_000);
    // Older than lastObservedActivityMs (12_000 < 18_000) -> falls back to nowMs
    expect(resolveAnchoredRemoteTurnStart(scopeStaleSwitch, 'turn-3', true, 12_000, 40_000)).toBe(40_000);

    // Future clock skew (nowMs < activityMs) on direct turn switch falls back to nowMs
    const scopeFutureSwitch = 'ws-a::hub-switch-future';
    expect(resolveAnchoredRemoteTurnStart(scopeFutureSwitch, 'turn-1', true, 10_000, 10_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scopeFutureSwitch, 'turn-2', true, 50_000, 45_000)).toBe(45_000);

    // Future clock skew and >=1h staleness after initial idle(null) fall back to nowMs
    const scopeNullFuture = 'ws-a::hub-null-idle-future';
    expect(resolveAnchoredRemoteTurnStart(scopeNullFuture, '', false, null, 10_000)).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scopeNullFuture, 'turn-1', true, 60_000, 50_000)).toBe(50_000);

    const scopeNullStale = 'ws-a::hub-null-idle-stale';
    expect(resolveAnchoredRemoteTurnStart(scopeNullStale, '', false, null, 10_000)).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scopeNullStale, 'turn-1', true, 20_000, 20_000 + 3_600_000)).toBe(
      20_000 + 3_600_000,
    );

    // Running -> idle(null) disappearance (prev.startedAtMs > 0) still falls back to nowMs on next turn
    const scopeDisappear = 'ws-a::hub-running-null-idle-disappear';
    expect(resolveAnchoredRemoteTurnStart(scopeDisappear, 'turn-1', true, 10_000, 10_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scopeDisappear, 'turn-1', false, null, 20_000)).toBeNull();
    expect(resolveAnchoredRemoteTurnStart(scopeDisappear, 'turn-2', true, 30_000, 50_000)).toBe(50_000);
  });

  it('preserves startedAtMs during continuous empty-key running updates and delayed turnKey hydration', () => {
    const scope = 'ws-a::hub-continuous-empty-key';
    // Continuously visible running session with empty turnKey whose lastActivityAtMs updates every 3s
    expect(resolveAnchoredRemoteTurnStart(scope, '', true, 10_000, 10_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scope, '', true, 13_000, 13_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scope, '', true, 16_000, 16_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scope, '', true, 19_000, 19_000)).toBe(10_000);
    // Delayed turnKey hydration at 22s preserves the original 10s anchor and locks the turnKey
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', true, 22_000, 22_000)).toBe(10_000);
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-1', true, 25_000, 25_000)).toBe(10_000);
    // A subsequent concrete turn switch still anchors to the new turn's strictly newer activityMs
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-2', true, 30_000, 35_000)).toBe(30_000);

    // StrictMode mount/unmount/remount effect cycle keeps the anchor observed and does not falsely reset on next tick
    const scopeStrict = 'ws-a::hub-strictmode-observed';
    expect(resolveAnchoredRemoteTurnStart(scopeStrict, '', true, 10_000, 10_000)).toBe(10_000);
    setRemoteTurnAnchorObserved(scopeStrict, true);
    setRemoteTurnAnchorObserved(scopeStrict, false);
    setRemoteTurnAnchorObserved(scopeStrict, true);
    expect(resolveAnchoredRemoteTurnStart(scopeStrict, '', true, 14_000, 14_000)).toBe(10_000);
  });

  it('rejects stale empty-key anchor reuse after an interrupted 20-minute switch while preserving close-gap hydration', () => {
    const t0 = 1_700_000_000_000;
    const scopeStale = 'ws-a::hub-empty-key-20m-switch';
    // Turn 1 starts without a turnKey, then user switches workstations (stage unmounts -> observation interrupted)
    expect(resolveAnchoredRemoteTurnStart(scopeStale, '', true, t0, t0)).toBe(t0);
    setRemoteTurnAnchorObserved(scopeStale, false);
    // 20 minutes later, turn-2 is running with a concrete turnKey and newer lastActivityAtMs
    const turn2ActivityMs = t0 + 20 * 60_000;
    const turn2NowMs = turn2ActivityMs + 15_000;
    expect(resolveAnchoredRemoteTurnStart(scopeStale, 'turn-2', true, turn2ActivityMs, turn2NowMs)).toBe(turn2ActivityMs);
    // Subsequent ticks for turn-2 stay anchored to turn2ActivityMs
    expect(resolveAnchoredRemoteTurnStart(scopeStale, 'turn-2', true, turn2NowMs + 5_000, turn2NowMs + 5_000)).toBe(
      turn2ActivityMs,
    );

    // Concrete-to-empty after an interrupted stale activity jump also rejects stale reuse
    const scopeConcreteToEmpty = 'ws-a::hub-concrete-to-empty-stale';
    expect(resolveAnchoredRemoteTurnStart(scopeConcreteToEmpty, 'turn-1', true, t0, t0)).toBe(t0);
    setRemoteTurnAnchorObserved(scopeConcreteToEmpty, false);
    expect(resolveAnchoredRemoteTurnStart(scopeConcreteToEmpty, '', true, turn2ActivityMs, turn2NowMs)).toBe(
      turn2ActivityMs,
    );

    // Returning after interruption while activityMs is unchanged or within grace still preserves t0
    const scopeHydrateSame = 'ws-a::hub-hydrate-same-activity';
    expect(resolveAnchoredRemoteTurnStart(scopeHydrateSame, '', true, t0, t0)).toBe(t0);
    setRemoteTurnAnchorObserved(scopeHydrateSame, false);
    expect(resolveAnchoredRemoteTurnStart(scopeHydrateSame, 'turn-1', true, t0, t0 + 8_000)).toBe(t0);

    const scopeHydrateClose = 'ws-a::hub-hydrate-close-activity';
    expect(resolveAnchoredRemoteTurnStart(scopeHydrateClose, '', true, t0, t0)).toBe(t0);
    setRemoteTurnAnchorObserved(scopeHydrateClose, false);
    expect(
      resolveAnchoredRemoteTurnStart(
        scopeHydrateClose,
        'turn-1',
        true,
        t0 + REMOTE_TURN_EMPTY_KEY_FLICKER_GRACE_MS,
        t0 + 4_000,
      ),
    ).toBe(t0);
  });
});
