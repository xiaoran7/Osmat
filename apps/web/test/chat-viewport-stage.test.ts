/**
 * Osmat — Chat Viewport Stage & Scroll State Machine Regression Suite (`chat-viewport-stage.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  AWAY_ENTER_PX,
  AWAY_EXIT_PX,
  computeAwayFromBottomState,
  groupVisibleIntoTurns,
  resolveScrollModeAfterUserScroll,
} from '../src/utils/chatViewportStage';
import { readScrollPosition, saveScrollPosition } from '../src/utils/experienceContinuity';

describe('@osmat/web Chat Viewport Stage & Scroll Pacing', () => {
  it('restores an explicit scroll to the top independently of another conversation', () => {
    saveScrollPosition('ah:first', 0);
    saveScrollPosition('ah:second', 452);
    expect(readScrollPosition('ah:first')).toBe(0);
    expect(readScrollPosition('ah:second')).toBe(452);
  });

  it('forgets the old reading position when jumping back to live output', () => {
    saveScrollPosition('ah:live', 130);
    saveScrollPosition('ah:live', null);
    expect(readScrollPosition('ah:live')).toBeNull();
  });

  it('maintains stable turn keys across windowed history expansion and optimistic confirmation', () => {
    const entries = [
      { id: 'u0', kind: 'user' },
      { id: 'a0', kind: 'assistant' },
      { id: 'u1', kind: 'user' },
      { id: 'a1', kind: 'assistant' },
      { id: 'u2', kind: 'user' },
    ];
    const sliced = groupVisibleIntoTurns(entries, 2, (e) => e.kind === 'user');
    expect(sliced.latestUserTurnIndex).toBe(2);
    expect(sliced.turns.map((t) => t.key)).toEqual(['turn-1', 'turn-2']);

    const full = groupVisibleIntoTurns(entries, 0, (e) => e.kind === 'user');
    expect(full.turns.map((t) => t.key)).toEqual(['turn-0', 'turn-1', 'turn-2']);
  });

  it('pauses on scroll up and resumes following near the bottom', () => {
    expect(
      resolveScrollModeAfterUserScroll({
        currentMode: 'paused',
        distFromBottom: 12,
        scrollTop: 3920,
        anchoredScrollTop: null,
        deltaY: 48,
      }),
    ).toBe('follow');

    expect(
      resolveScrollModeAfterUserScroll({
        currentMode: 'follow',
        distFromBottom: 220,
        scrollTop: 3200,
        anchoredScrollTop: null,
        deltaY: -40,
      }),
    ).toBe('paused');

    expect(computeAwayFromBottomState({ distFromBottom: AWAY_ENTER_PX + 1, wasAway: false })).toBe(true);
    expect(computeAwayFromBottomState({ distFromBottom: AWAY_EXIT_PX + 10, wasAway: true })).toBe(true);
    expect(computeAwayFromBottomState({ distFromBottom: AWAY_EXIT_PX - 1, wasAway: true })).toBe(false);
  });
});
