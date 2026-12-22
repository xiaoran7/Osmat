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
  resolveReadingTop,
} from '../src/utils/chatViewportStage';
import {
  clearScrollPositions, readHistoryStart, readMessageAnchor, readScrollPosition, saveScrollPosition,
} from '../src/utils/experienceContinuity';

describe('@osmat/web Chat Viewport Stage & Scroll Pacing', () => {
  it('remembers the visible message and discards only relay positions when switching services', () => {
    const anchor = { id: 17, offset: -34.5 };
    saveScrollPosition('local:kept', 203, 8);
    saveScrollPosition('dovet:first', 2400, undefined, anchor);
    saveScrollPosition('dovet:second', 0, undefined, { id: 1, offset: 10 });
    expect(readMessageAnchor('dovet:first')).toEqual(anchor);
    clearScrollPositions('dovet:');
    expect(readMessageAnchor('dovet:first')).toBeUndefined();
    expect(readScrollPosition('dovet:second')).toBeNull();
    expect(readHistoryStart('local:kept')).toBe(8);
  });

  it('keeps a tool row and its history window together for the same session', () => {
    const tool = { id: 'tool:call-a-17', offset: -32 };
    saveScrollPosition('ah:runner::work', 280, 5, tool);
    expect(readMessageAnchor('ah:runner::work')).toEqual(tool);
    expect(readHistoryStart('ah:runner::work')).toBe(5);
    saveScrollPosition('ah:runner::work', null);
    expect(readMessageAnchor('ah:runner::work')).toBeUndefined();
  });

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

  it('keeps the start of expanded history with its scroll offset until following resumes', () => {
    saveScrollPosition('local:reading', 0, 0);
    saveScrollPosition('local:other', 350, 12);
    expect(readHistoryStart('local:reading')).toBe(0);
    expect(readScrollPosition('local:other')).toBe(350);
    expect(readHistoryStart('local:other')).toBe(12);
    saveScrollPosition('local:reading', null);
    expect(readHistoryStart('local:reading')).toBeUndefined();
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

  it('keeps a slow upward scroll paused across snapshots and resumes only at the bottom', () => {
    let saved: number | null = null;
    for (let top = 999; top >= 936; top--) {
      saved = resolveReadingTop(saved, top + 1, top, 1000);
      expect(saved).toBe(top);
    }
    expect(resolveReadingTop(saved, 936, 936, 1500)).toBe(936);
    expect(resolveReadingTop(saved, 936, 1488, 1500)).toBe(1488);
    expect(resolveReadingTop(1488, 1488, 1499.7, 1500)).toBeNull();
  });

  it('retains the reading target when partial history clamps the viewport, including after reload', () => {
    expect(resolveReadingTop(944, 944, 300, 300)).toBe(944);
    expect(resolveReadingTop(944, 0, 0, 0)).toBe(944);
    expect(resolveReadingTop(944, 0, 0, 1000)).toBe(944);
    expect(resolveReadingTop(944, 300, 210, 300)).toBe(210);
    expect(resolveReadingTop(0, 0, 0, 1000)).toBe(0);
  });

  it('keeps following when content grows or shrinks at the bottom', () => {
    expect(resolveReadingTop(null, 1000, 1000, 1200)).toBeNull();
    expect(resolveReadingTop(null, 1000, 800, 800)).toBeNull();
  });

  it('applies hysteresis only to the jump button', () => {
    expect(computeAwayFromBottomState({ distFromBottom: AWAY_ENTER_PX + 1, wasAway: false })).toBe(true);
    expect(computeAwayFromBottomState({ distFromBottom: AWAY_EXIT_PX + 10, wasAway: true })).toBe(true);
    expect(computeAwayFromBottomState({ distFromBottom: AWAY_EXIT_PX - 1, wasAway: true })).toBe(false);
  });
});
