import { beforeEach, describe, expect, it } from 'vitest';
import {
  REMOTE_TURN_EMPTY_KEY_FLICKER_GRACE_MS,
  resetRemoteTurnStartAnchorsForTest,
  resolveAnchoredRemoteTurnStart,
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
    expect(resolveAnchoredRemoteTurnStart(scope, 'turn-2', true, 20_000, 45_000, { isWaiting: false })).toBe(45_000);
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

    // Once turnKey is locked to 'turn-after-approval', a subsequent different non-empty turnKey after waiting resets
    expect(
      resolveAnchoredRemoteTurnStart(scope, 'turn-after-approval', false, initialAnchor + 55_000, initialAnchor + 55_000, {
        isWaiting: true,
      }),
    ).toBeNull();
    expect(
      resolveAnchoredRemoteTurnStart(scope, 'turn-next', true, initialAnchor + 60_000, initialAnchor + 65_000, {
        isWaiting: false,
      }),
    ).toBe(initialAnchor + 65_000);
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
});
