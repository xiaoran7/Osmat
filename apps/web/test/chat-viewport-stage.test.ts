/**
 * Osmat — Chat Viewport Stage & Scroll State Machine Regression Suite (`chat-viewport-stage.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  AWAY_ENTER_PX,
  AWAY_EXIT_PX,
  DESKTOP_REST_CUSHION_PX,
  MOBILE_REST_CUSHION_PX,
  computeAwayFromBottomState,
  computeChatViewportStageMetrics,
  computePromptAnchorScrollTop,
  groupVisibleIntoTurns,
  resolveScrollModeAfterUserScroll,
} from '../src/utils/chatViewportStage';

describe('@osmat/web Chat Viewport Stage & Scroll Pacing', () => {
  it('allocates comfortable resting bottom breathing space and ~80% live stage below ~20% anchor', () => {
    const mobile = computeChatViewportStageMetrics(680, true);
    expect(mobile.restCushion).toBe(MOBILE_REST_CUSHION_PX);
    expect(mobile.anchorTop).toBe(136);
    expect(mobile.stageMinHeight + mobile.restCushion).toBe(mobile.viewportHeight - mobile.anchorTop);

    const desktop = computeChatViewportStageMetrics(880, false);
    expect(desktop.restCushion).toBe(DESKTOP_REST_CUSHION_PX);
    expect(desktop.anchorTop).toBe(148);
    expect(desktop.stageMinHeight + desktop.restCushion).toBe(desktop.viewportHeight - desktop.anchorTop);
  });

  it('keeps short/new chats calm at top and glides long chats smoothly upward on prompt send', () => {
    expect(
      computePromptAnchorScrollTop({
        viewportHeight: 680,
        promptOffsetTop: 28,
        promptHeight: 46,
        maxScrollTop: 0,
        isMobile: true,
      }),
    ).toBe(0);

    expect(
      computePromptAnchorScrollTop({
        viewportHeight: 680,
        promptOffsetTop: 3600,
        promptHeight: 54,
        maxScrollTop: 3900,
        isMobile: true,
      }),
    ).toBe(3600 - 136);

    // Tall prompt (>28% viewport) compacts top context band to keep reply space generous
    expect(
      computePromptAnchorScrollTop({
        viewportHeight: 680,
        promptOffsetTop: 3600,
        promptHeight: 240,
        maxScrollTop: 3900,
        isMobile: true,
      }),
    ).toBe(3600 - Math.round(680 * 0.08));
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

  it('transitions cleanly between anchored, paused, and follow modes with hysteresis', () => {
    expect(
      resolveScrollModeAfterUserScroll({
        currentMode: 'anchored',
        distFromBottom: 0,
        scrollTop: 3464,
        anchoredScrollTop: 3464,
        deltaY: 5,
      }),
    ).toBe('anchored');

    expect(
      resolveScrollModeAfterUserScroll({
        currentMode: 'anchored',
        distFromBottom: 12,
        scrollTop: 3920,
        anchoredScrollTop: 3464,
        deltaY: 48,
      }),
    ).toBe('follow');

    expect(
      resolveScrollModeAfterUserScroll({
        currentMode: 'anchored',
        distFromBottom: 220,
        scrollTop: 3200,
        anchoredScrollTop: 3464,
        deltaY: -40,
      }),
    ).toBe('paused');

    expect(computeAwayFromBottomState({ distFromBottom: AWAY_ENTER_PX + 1, wasAway: false })).toBe(true);
    expect(computeAwayFromBottomState({ distFromBottom: AWAY_EXIT_PX + 10, wasAway: true })).toBe(true);
    expect(computeAwayFromBottomState({ distFromBottom: AWAY_EXIT_PX - 1, wasAway: true })).toBe(false);
  });
});
