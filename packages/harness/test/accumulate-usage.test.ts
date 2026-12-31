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
  it.each([true, false])('keeps the prompt lower bound of a cache-only turn (first=%s)', (first) => {
    const total: WireTokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const cached = { inputTokens: 0, outputTokens: 12, cacheReadTokens: 400, cacheWriteTokens: 0, reported: true };
    const ordinary = { inputTokens: 1000, totalInputTokens: 1000, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0 };
    for (const turn of first ? [cached, ordinary] : [ordinary, cached]) accumulateUsage(total, turn);
    expect(total).toMatchObject({ totalInputTokens: 1400, inputTokens: 1000, cacheReadTokens: 400, outputTokens: 37 });
    expect(total.cacheInputTokens).toBeUndefined();
  });

  it('preserves prior turn cacheInputTokens when initializing totalInputTokens on a later explicit turn (400-token drift -> 0)', () => {
    const total: WireTokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };

    // Turn 1 omits totalInputTokens but includes cacheInputTokens > inputTokens (100 uncached + 400 cached = 500)
    accumulateUsage(total, {
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      cacheInputTokens: 500,
      reported: true,
    });
    expect(total.totalInputTokens).toBe(500);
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

  it('preserves prior uncached turn inputTokens when followed by a cached turn and then an explicit totalInputTokens turn', () => {
    const total: WireTokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };

    // Turn 1: uncached turn (cacheInputTokens === undefined, totalInputTokens === undefined)
    accumulateUsage(total, {
      inputTokens: 1000,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reported: true,
    });
    expect(total.totalInputTokens).toBeUndefined();

    // Turn 2: cached turn with cacheInputTokens > inputTokens -> initializes from prevInputTokens (1000) + 500 = 1500
    accumulateUsage(total, {
      inputTokens: 100,
      outputTokens: 30,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      cacheInputTokens: 500,
      reported: true,
    });
    expect(total.totalInputTokens).toBe(1500);
    expect(total.cacheInputTokens).toBe(500);

    // Turn 3: explicit totalInputTokens (200) -> 1500 + 200 = 1700 (must not drop Turn 1's 1000)
    accumulateUsage(total, {
      inputTokens: 200,
      outputTokens: 20,
      totalInputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reported: true,
    });
    expect(total.totalInputTokens).toBe(1700);
    expect(total.inputTokens).toBe(1300);
  });

  it('preserves uncached tokens when merging an aggregated child usage whose cacheInputTokens < inputTokens', () => {
    const child: WireTokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    accumulateUsage(child, {
      inputTokens: 1000,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reported: true,
    });
    accumulateUsage(child, {
      inputTokens: 200,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheInputTokens: 200,
      reported: true,
    });
    expect(child.totalInputTokens).toBeUndefined();
    expect(child.inputTokens).toBe(1200);
    expect(child.cacheInputTokens).toBe(200);

    const parent: WireTokenUsage = {
      inputTokens: 500,
      outputTokens: 20,
      totalInputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reported: true,
    };
    accumulateUsage(parent, child);
    expect(parent.totalInputTokens).toBe(1700);
    expect(parent.inputTokens).toBe(1700);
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
