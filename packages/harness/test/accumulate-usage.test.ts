/**
 * Behavioral Regression Suite for mixed-turn `accumulateUsage` in `@osmat/harness`.
 * Verifies cached input tokens (`cacheInputTokens`) are never dropped across turn boundaries
 * when mixing turns with and without explicit `totalInputTokens`.
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import type { WireTokenUsage } from '@osmat/protocol';
import { accumulateUsage } from '../src/agent-context.js';

describe('accumulateUsage mixed-turn cacheInputTokens preservation', () => {
  it('preserves prior turn cacheInputTokens when initializing totalInputTokens on a later explicit turn (400-token drift -> 0)', () => {
    const total: WireTokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };

    // Turn 1 omits totalInputTokens but includes cacheInputTokens (100 uncached + 400 cached = 500)
    accumulateUsage(total, {
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      cacheInputTokens: 500,
      reported: true,
    });
    expect(total.totalInputTokens).toBeUndefined();
    expect(total.cacheInputTokens).toBe(500);

    // Turn 2 provides explicit totalInputTokens (850) -> total must be 500 + 850 = 1350 (not 950)
    accumulateUsage(total, {
      inputTokens: 850,
      outputTokens: 60,
      totalInputTokens: 850,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheInputTokens: 850,
      reported: true,
    });
    expect(total.totalInputTokens).toBe(1350);
    expect(total.cacheInputTokens).toBe(1350);
    expect(total.inputTokens).toBe(950);
    expect(total.outputTokens).toBe(100);
  });

  it('preserves later turn cacheInputTokens when adding an implicit turn after an explicit totalInputTokens turn', () => {
    const total: WireTokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };

    accumulateUsage(total, {
      inputTokens: 850,
      outputTokens: 60,
      totalInputTokens: 850,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheInputTokens: 850,
      reported: true,
    });
    accumulateUsage(total, {
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      cacheInputTokens: 500,
      reported: true,
    });
    expect(total.totalInputTokens).toBe(1350);
    expect(total.cacheInputTokens).toBe(1350);

    // Subsequent uncached turn without totalInputTokens or cacheInputTokens still falls back to inputTokens
    accumulateUsage(total, {
      inputTokens: 80,
      outputTokens: 15,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reported: true,
    });
    expect(total.totalInputTokens).toBe(1430);
    expect(total.cacheInputTokens).toBe(1350);
  });
});
