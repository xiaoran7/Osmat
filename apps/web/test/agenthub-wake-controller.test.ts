import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createAgentHubWakeController,
  DEFAULT_WAKE_STALE_THRESHOLD_MS,
  type WakeExecutionContext,
} from '../src/state/agentHubWake';

describe('createAgentHubWakeController background online latch', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('latches online while hidden and forces immediate revival on short foreground return (< 3s)', () => {
    let nowMs = 10_000;
    let hidden = false;
    const wakes: WakeExecutionContext[] = [];
    const wake = createAgentHubWakeController({
      isHidden: () => hidden,
      now: () => nowMs,
      onWake: (ctx) => wakes.push(ctx),
    });

    try {
      hidden = true;
      wake.handleVisibilityChange();

      nowMs += 400;
      wake.handleOnline();
      expect(wakes).toHaveLength(0);

      nowMs += 500;
      hidden = false;
      wake.handleVisibilityChange();

      expect(wakes).toEqual([
        {
          reason: 'visibility',
          forceRevive: true,
          staleThresholdMs: 0,
          hiddenDurationMs: 900,
        },
      ]);

      // Subsequent short hide without online resets back to normal threshold
      nowMs += 2_000;
      hidden = true;
      wake.handleVisibilityChange();

      nowMs += 800;
      hidden = false;
      wake.handleVisibilityChange();

      expect(wakes).toHaveLength(2);
      expect(wakes[1]).toEqual({
        reason: 'visibility',
        forceRevive: false,
        staleThresholdMs: DEFAULT_WAKE_STALE_THRESHOLD_MS,
        hiddenDurationMs: 800,
      });
    } finally {
      wake.dispose();
    }
  });

  it('keeps normal short hidden return (< 3s) without online at 20_000 ms staleThresholdMs', () => {
    let nowMs = 20_000;
    let hidden = false;
    const wakes: WakeExecutionContext[] = [];
    const wake = createAgentHubWakeController({
      isHidden: () => hidden,
      now: () => nowMs,
      onWake: (ctx) => wakes.push(ctx),
    });

    try {
      hidden = true;
      wake.handleVisibilityChange();

      nowMs += 1_500;
      hidden = false;
      wake.handleVisibilityChange();

      expect(wakes).toEqual([
        {
          reason: 'visibility',
          forceRevive: false,
          staleThresholdMs: DEFAULT_WAKE_STALE_THRESHOLD_MS,
          hiddenDurationMs: 1_500,
        },
      ]);
    } finally {
      wake.dispose();
    }
  });

  it('preserves forceRevive across 1s cooldown trailing wake and re-hide with online', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(30_000);
    let hidden = false;
    const wakes: WakeExecutionContext[] = [];
    const wake = createAgentHubWakeController({
      isHidden: () => hidden,
      onWake: (ctx) => wakes.push(ctx),
    });

    try {
      // Initial leading wake establishes cooldown window
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(500);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toMatchObject({ forceRevive: false, staleThresholdMs: DEFAULT_WAKE_STALE_THRESHOLD_MS });

      // Hide + online + short return within 1s cooldown -> deferred trailing wake keeps forceRevive: true
      await vi.advanceTimersByTimeAsync(100);
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(100);
      wake.handleOnline();
      await vi.advanceTimersByTimeAsync(100);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wake.hasPendingTrailingWake()).toBe(true);
      expect(wakes).toHaveLength(1);

      // Re-hide before trailing wake fires without another online -> unconsumed latch still survives
      await vi.advanceTimersByTimeAsync(100);
      hidden = true;
      wake.handleVisibilityChange();
      expect(wake.hasPendingTrailingWake()).toBe(false);
      await vi.advanceTimersByTimeAsync(50);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wake.hasPendingTrailingWake()).toBe(true);

      // Re-hide again + trigger online -> still keeps forceRevive: true on return
      await vi.advanceTimersByTimeAsync(50);
      hidden = true;
      wake.handleVisibilityChange();
      expect(wake.hasPendingTrailingWake()).toBe(false);
      await vi.advanceTimersByTimeAsync(50);
      wake.handleOnline();
      await vi.advanceTimersByTimeAsync(50);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wake.hasPendingTrailingWake()).toBe(true);

      await vi.advanceTimersByTimeAsync(400);
      expect(wake.hasPendingTrailingWake()).toBe(false);
      expect(wakes).toHaveLength(2);
      expect(wakes[1]).toMatchObject({
        reason: 'visibility',
        forceRevive: true,
        staleThresholdMs: 0,
      });

      // Next wake after cooldown without online is not sticky
      await vi.advanceTimersByTimeAsync(1_200);
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(400);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wakes).toHaveLength(3);
      expect(wakes[2]).toMatchObject({
        reason: 'visibility',
        forceRevive: false,
        staleThresholdMs: DEFAULT_WAKE_STALE_THRESHOLD_MS,
      });
    } finally {
      wake.dispose();
    }
  });

  it('clears latched background online flag and pending timers on dispose()', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(40_000);
    let hidden = false;
    const wakes: WakeExecutionContext[] = [];
    const wake = createAgentHubWakeController({
      isHidden: () => hidden,
      onWake: (ctx) => wakes.push(ctx),
    });

    hidden = true;
    wake.handleVisibilityChange();
    await vi.advanceTimersByTimeAsync(200);
    wake.handleOnline();
    wake.dispose();

    hidden = false;
    wake.handleVisibilityChange();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(wake.hasPendingTrailingWake()).toBe(false);
    expect(wakes).toHaveLength(0);
  });

  it('latches pending forceRevive when foreground online during 1s cooldown is immediately hidden', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    let hidden = false;
    const wakes: WakeExecutionContext[] = [];
    const wake = createAgentHubWakeController({
      isHidden: () => hidden,
      onWake: (ctx) => wakes.push(ctx),
    });

    try {
      // Establish 1s cooldown window with a normal short wake
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(400);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wakes).toHaveLength(1);
      expect(wakes[0]).toMatchObject({ forceRevive: false, staleThresholdMs: DEFAULT_WAKE_STALE_THRESHOLD_MS });

      // Foreground online during cooldown schedules pending forceRevive: true
      await vi.advanceTimersByTimeAsync(100);
      wake.handleOnline();
      expect(wake.hasPendingTrailingWake()).toBe(true);
      expect(wakes).toHaveLength(1);

      // Immediately hide before trailing wake fires -> cancelPending() must not drop pending.forceRevive
      await vi.advanceTimersByTimeAsync(50);
      hidden = true;
      wake.handleVisibilityChange();
      expect(wake.hasPendingTrailingWake()).toBe(false);

      // Short foreground return (< 3s) after cooldown still forces immediate revival
      await vi.advanceTimersByTimeAsync(1_000);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wakes).toHaveLength(2);
      expect(wakes[1]).toEqual({
        reason: 'visibility',
        forceRevive: true,
        staleThresholdMs: 0,
        hiddenDurationMs: 1_000,
      });

      // Subsequent short hide without online resets back to normal threshold
      await vi.advanceTimersByTimeAsync(1_200);
      hidden = true;
      wake.handleVisibilityChange();
      await vi.advanceTimersByTimeAsync(500);
      hidden = false;
      wake.handleVisibilityChange();
      expect(wakes).toHaveLength(3);
      expect(wakes[2]).toEqual({
        reason: 'visibility',
        forceRevive: false,
        staleThresholdMs: DEFAULT_WAKE_STALE_THRESHOLD_MS,
        hiddenDurationMs: 500,
      });
    } finally {
      wake.dispose();
    }
  });
});
