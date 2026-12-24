/**
 * Osmat — Chat Viewport Stage & Scroll State Machine Regression Suite (`chat-viewport-stage.test.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  AWAY_ENTER_PX,
  AWAY_EXIT_PX,
  BOTTOM_EPSILON_PX,
  computeAwayFromBottomState,
  DETAIL_CLICK_SELECTOR,
  DETAIL_SCROLL_SELECTOR,
  groupVisibleIntoTurns,
  resolveBottomEpsilon,
  resolveReadingTop,
  shouldPauseFollowForClick,
  shouldPauseFollowForInnerScroll,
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

  it('computes a zoom-aware bottom epsilon with safe fallbacks for invalid zoom values', () => {
    expect(BOTTOM_EPSILON_PX).toBe(2);
    expect(resolveBottomEpsilon()).toBe(2);
    expect(resolveBottomEpsilon(1)).toBe(2);
    expect(resolveBottomEpsilon(1.25)).toBe(2);
    expect(resolveBottomEpsilon(0.75)).toBe(3);
    expect(resolveBottomEpsilon(0.5)).toBe(4);
    expect(resolveBottomEpsilon(0)).toBe(BOTTOM_EPSILON_PX);
    expect(resolveBottomEpsilon(-1)).toBe(BOTTOM_EPSILON_PX);
    expect(resolveBottomEpsilon(Number.NaN)).toBe(BOTTOM_EPSILON_PX);
  });

  it('resumes live follow when 125% CSS zoom leaves a 1.2px bottom residual', () => {
    const epsilon125 = resolveBottomEpsilon(1.25);
    expect(resolveReadingTop(1488, 1488, 1498.8, 1500, epsilon125)).toBeNull();
    expect(resolveReadingTop(2490, 2490, 2581.8, 2583, epsilon125)).toBeNull();
    // A 1px upward scroll from maxTop must still pause follow instead of snapping back.
    expect(resolveReadingTop(null, 1500, 1499, 1500, epsilon125)).toBe(1499);
  });

  it('retains saved reading target on clamped partial-history snapshots at 125% zoom', () => {
    const epsilon125 = resolveBottomEpsilon(1.25);
    expect(resolveReadingTop(944, 944, 298.8, 300, epsilon125)).toBe(944);
    expect(resolveReadingTop(944, 300, 298.8, 300, epsilon125)).toBe(298.8);
  });

  it('pauses follow for vertically overflowing inner blocks even at the bottom edge, while ignoring horizontal-only scrolls', () => {
    // Vertically overflowing tool/thinking/code block ALWAYS pauses follow (including at the live edge).
    expect(shouldPauseFollowForInnerScroll({ scrollHeight: 480, clientHeight: 240 })).toBe(true);
    expect(shouldPauseFollowForInnerScroll({ scrollHeight: 242, clientHeight: 240 })).toBe(true);

    // Pure horizontal scroll with no vertical overflow (<= 1px rounding tolerance) does not pause follow.
    expect(shouldPauseFollowForInnerScroll({ scrollHeight: 240, clientHeight: 240 })).toBe(false);
    expect(shouldPauseFollowForInnerScroll({ scrollHeight: 241, clientHeight: 240 })).toBe(false);

    // Disclosure click selectors include summary/aria-expanded, while scroll excludes them.
    expect(DETAIL_CLICK_SELECTOR).toContain('summary');
    expect(DETAIL_CLICK_SELECTOR).toContain('button[aria-expanded]');
    expect(DETAIL_SCROLL_SELECTOR).toContain('.md-code-card');
    expect(DETAIL_SCROLL_SELECTOR).toContain('.ah-activity-unified');
    expect(DETAIL_SCROLL_SELECTOR).toContain('.cds-thinking');
    expect(DETAIL_SCROLL_SELECTOR).not.toContain('summary');
  });

  it('pauses follow only for disclosure controls and tool activity tabs, not Copy/Wrap/Quote or inert card clicks', () => {
    interface MockNode {
      tag: string;
      classes?: string[];
      attrs?: Record<string, string>;
      parent?: MockNode;
    }

    const matchesSimple = (node: MockNode, simple: string): boolean => {
      const tagMatch = simple.match(/^[a-zA-Z0-9-]+/);
      if (tagMatch && node.tag.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
      for (const cls of simple.match(/\.[a-zA-Z0-9_-]+/g) ?? []) {
        if (!(node.classes ?? []).includes(cls.slice(1))) return false;
      }
      for (const attr of simple.match(/\[[^\]]+\]/g) ?? []) {
        const eq = attr.indexOf('=');
        if (eq === -1) {
          const key = attr.slice(1, -1);
          if (!node.attrs || !(key in node.attrs)) return false;
        } else {
          const key = attr.slice(1, eq);
          const val = attr.slice(eq + 1, -1).replace(/^["']|["']$/g, '');
          if (node.attrs?.[key] !== val) return false;
        }
      }
      return true;
    };

    const matchesComplex = (node: MockNode, complex: string): boolean => {
      const parts = complex.trim().split(/\s+/);
      if (!matchesSimple(node, parts[parts.length - 1])) return false;
      let cursor = node.parent;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cursor && !matchesSimple(cursor, parts[i])) cursor = cursor.parent;
        if (!cursor) return false;
        cursor = cursor.parent;
      }
      return true;
    };

    const makeEl = (node: MockNode): Pick<Element, 'closest'> => ({
      closest(selector: string): Element | null {
        const clauses = selector.split(',').map((s) => s.trim()).filter(Boolean);
        let cursor: MockNode | undefined = node;
        while (cursor) {
          if (clauses.some((clause) => matchesComplex(cursor!, clause))) {
            return cursor as unknown as Element;
          }
          cursor = cursor.parent;
        }
        return null;
      },
    });

    const codeCard: MockNode = { tag: 'div', classes: ['md-code-card'] };
    const activityCard: MockNode = { tag: 'div', classes: ['ah-activity-unified'] };
    const thinkingCard: MockNode = { tag: 'div', classes: ['cds-thinking', 'ah-thinking-accordion'] };
    const bgTasksBlock: MockNode = { tag: 'div', classes: ['remote-bg-tasks-block'] };

    // Positive: disclosure controls and tool activity tabs (including nested child spans/SVGs) pause follow.
    expect(DETAIL_CLICK_SELECTOR).toBe('summary, button[aria-expanded], .ah-activity-unified [role="tab"]');
    expect(shouldPauseFollowForClick(makeEl({ tag: 'summary' }))).toBe(true);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'span',
      parent: { tag: 'button', classes: ['remote-card-mini-copy'], attrs: { 'aria-expanded': 'false' }, parent: codeCard },
    }))).toBe(true);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'svg',
      parent: { tag: 'button', classes: ['cds-thinking-toggle'], attrs: { 'aria-expanded': 'false' }, parent: thinkingCard },
    }))).toBe(true);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'span',
      parent: { tag: 'button', classes: ['ah-activity-unified-main'], attrs: { 'aria-expanded': 'true' }, parent: activityCard },
    }))).toBe(true);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'button',
      classes: ['remote-bg-tasks-trigger'],
      attrs: { 'aria-expanded': 'false' },
      parent: bgTasksBlock,
    }))).toBe(true);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'span',
      parent: { tag: 'button', classes: ['ah-activity-subtab'], attrs: { role: 'tab', 'aria-selected': 'false' }, parent: activityCard },
    }))).toBe(true);

    // Negative: non-disclosure actions and inert content inside cards must keep live follow active.
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'span',
      parent: { tag: 'button', classes: ['remote-card-mini-copy'], parent: codeCard },
    }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'button',
      classes: ['remote-card-mini-copy'],
      attrs: { 'aria-pressed': 'false' },
      parent: codeCard,
    }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'span',
      parent: { tag: 'button', classes: ['cds-thinking-copy'], parent: thinkingCard },
    }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({
      tag: 'button',
      classes: ['remote-quote-btn'],
      parent: activityCard,
    }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({ tag: 'code', parent: { tag: 'pre', parent: codeCard } }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({ tag: 'div', parent: activityCard }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({ tag: 'p', parent: thinkingCard }))).toBe(false);
    expect(shouldPauseFollowForClick(makeEl({ tag: 'span', parent: bgTasksBlock }))).toBe(false);
    expect(shouldPauseFollowForClick(null)).toBe(false);
    expect(shouldPauseFollowForClick(undefined)).toBe(false);
  });
});
