/**
 * Osmat — External Detail Panels & Swarm Host-Shift Viewport Regression Suite (`chat-viewport-external-panels.test.ts`).
 * Covers AgentHubSwarmPanel and .ah-interventions capture-phase pause listeners and host-top anchor compensation.
 * Author: Tanner
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
}

let activeHarness: HookHarness | null = null;
function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef<T>(initial: T) {
      const h = activeHarness;
      if (!h) return actual.useRef(initial);
      const idx = h.cursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: initial };
      return h.refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useCallback(fn, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        h.memos[idx] = { value: fn, deps };
        return fn;
      }
      return prev.value as T;
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      const idx = h.cursor++;
      h.pendingEffects.push({ index: idx, create, deps });
    },
  };
});

import {
  compensateHostTopShift,
  DETAIL_SCROLL_SELECTOR,
  EXTERNAL_DETAIL_SCOPE_SELECTOR,
  isInExternalDetailScope,
} from '../src/utils/chatViewportStage';
import { resetScrollMapCacheForTest } from '../src/utils/experienceContinuity';
import { useOsmatChatViewportStage } from '../src/utils/useChatViewportStage';

class FakeElement {
  tagName: string;
  classes: Set<string>;
  attrs: Record<string, string>;
  parent: FakeElement | null;
  scrollHeight: number;
  clientHeight: number;

  constructor(spec: {
    tag: string;
    classes?: string[];
    attrs?: Record<string, string>;
    parent?: FakeElement | null;
    scrollHeight?: number;
    clientHeight?: number;
  }) {
    this.tagName = spec.tag.toLowerCase();
    this.classes = new Set(spec.classes ?? []);
    this.attrs = spec.attrs ?? {};
    this.parent = spec.parent ?? null;
    this.scrollHeight = spec.scrollHeight ?? 100;
    this.clientHeight = spec.clientHeight ?? 100;
  }

  matchesSingle(selector: string): boolean {
    const trimmed = selector.trim();
    if (trimmed.includes(' ')) {
      const [ancestorSel, ...rest] = trimmed.split(/\s+/);
      if (!this.matchesSingle(rest.join(' '))) return false;
      let cur = this.parent;
      while (cur) {
        if (cur.matchesSingle(ancestorSel)) return true;
        cur = cur.parent;
      }
      return false;
    }
    for (const neg of trimmed.matchAll(/:not\(([^)]+)\)/g)) {
      if (this.matchesSingle(neg[1].trim())) return false;
    }
    const base = trimmed.replace(/:not\([^)]+\)/g, '');
    const attrMatches = [...base.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)];
    const withoutAttrs = base.replace(/\[[^\]]+\]/g, '');
    const classMatches = [...withoutAttrs.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
    const tagPart = withoutAttrs.replace(/\.[a-zA-Z0-9_-]+/g, '').trim().toLowerCase();
    if (tagPart && this.tagName !== tagPart) return false;
    for (const cls of classMatches) {
      if (!this.classes.has(cls)) return false;
    }
    for (const [, name, val] of attrMatches) {
      if (!(name in this.attrs)) return false;
      if (val !== undefined && this.attrs[name] !== val) return false;
    }
    return true;
  }

  closest(selector: string): FakeElement | null {
    const parts = selector.split(',');
    let cur: FakeElement | null = this;
    while (cur) {
      if (parts.some((p) => cur!.matchesSingle(p))) return cur;
      cur = cur.parent;
    }
    return null;
  }
}

interface MockCardSpec {
  id: string;
  docTop: number;
  height: number;
}

function createMockStageDom(initial: {
  hostTop: number;
  clientHeight: number;
  scrollHeight: number;
  scrollTop: number;
  cards: MockCardSpec[];
}) {
  let hostTop = initial.hostTop;
  let clientHeight = initial.clientHeight;
  let scrollHeight = initial.scrollHeight;
  let scrollTop = initial.scrollTop;
  let cards = initial.cards.map((c) => ({ ...c }));
  const hostListeners: Array<{ type: string; fn: (e: Event) => void; capture: boolean }> = [];
  const rootListeners: Array<{ type: string; fn: (e: Event) => void; capture: boolean }> = [];
  const insideHostNodes = new Set<unknown>();

  const makeCardEl = (card: MockCardSpec) => ({
    dataset: { messageId: card.id },
    offsetHeight: card.height,
    getBoundingClientRect: () => ({
      top: hostTop + card.docTop - scrollTop,
      bottom: hostTop + card.docTop - scrollTop + card.height,
      height: card.height,
    }),
  });

  const host = {
    get clientHeight() { return clientHeight; },
    set clientHeight(v: number) { clientHeight = v; },
    clientWidth: 1000,
    offsetWidth: 1000,
    get scrollHeight() { return scrollHeight; },
    set scrollHeight(v: number) { scrollHeight = v; },
    get scrollTop() { return scrollTop; },
    set scrollTop(v: number) {
      const maxTop = Math.max(0, scrollHeight - clientHeight);
      scrollTop = Math.max(0, Math.min(v, maxTop));
    },
    style: { overflowAnchor: '', setProperty: () => {} },
    contains: (node: unknown) => node === host || insideHostNodes.has(node),
    getBoundingClientRect: () => ({ top: hostTop, bottom: hostTop + clientHeight, height: clientHeight }),
    querySelector: (selector: string) => {
      if (selector === '[data-message-id]') return cards[0] ? makeCardEl(cards[0]) : null;
      const m = /^\[data-message-id="(.+)"\]$/.exec(selector);
      if (m) {
        const found = cards.find((c) => c.id === m[1]);
        return found ? makeCardEl(found) : null;
      }
      return null;
    },
    querySelectorAll: (selector: string) => (selector === '[data-message-id]' ? cards.map(makeCardEl) : []),
    addEventListener: (type: string, fn: (e: Event) => void, opts?: boolean | AddEventListenerOptions) => {
      hostListeners.push({ type, fn, capture: typeof opts === 'boolean' ? opts : Boolean(opts?.capture) });
    },
    removeEventListener: (type: string, fn: (e: Event) => void, opts?: boolean | EventListenerOptions) => {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const idx = hostListeners.findIndex((l) => l.type === type && l.fn === fn && l.capture === capture);
      if (idx >= 0) hostListeners.splice(idx, 1);
    },
    scrollTo: ({ top }: { top: number }) => {
      host.scrollTop = top;
    },
    markInsideHost(node: unknown) {
      insideHostNodes.add(node);
    },
    shiftHostTop(nextHostTop: number, nextClientHeight = clientHeight) {
      hostTop = nextHostTop;
      clientHeight = nextClientHeight;
      const maxTop = Math.max(0, scrollHeight - clientHeight);
      if (scrollTop > maxTop) scrollTop = maxTop;
    },
    cardOffset(id: string): number {
      const card = cards.find((c) => c.id === id);
      if (!card) throw new Error(`missing card ${id}`);
      return card.docTop - scrollTop;
    },
    cardScreenTop(id: string): number {
      const card = cards.find((c) => c.id === id);
      if (!card) throw new Error(`missing card ${id}`);
      return hostTop + card.docTop - scrollTop;
    },
  };

  const stageRoot = {
    addEventListener: (type: string, fn: (e: Event) => void, opts?: boolean | AddEventListenerOptions) => {
      rootListeners.push({ type, fn, capture: typeof opts === 'boolean' ? opts : Boolean(opts?.capture) });
    },
    removeEventListener: (type: string, fn: (e: Event) => void, opts?: boolean | EventListenerOptions) => {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      const idx = rootListeners.findIndex((l) => l.type === type && l.fn === fn && l.capture === capture);
      if (idx >= 0) rootListeners.splice(idx, 1);
    },
    dispatchCapture(type: string, target: unknown) {
      const evt = { target } as unknown as Event;
      for (const l of [...rootListeners]) {
        if (l.type === type && l.capture) l.fn(evt);
      }
    },
    listenerCount: () => rootListeners.length,
  };

  return { host, stageRoot };
}

function mountViewportStage(
  getHost: () => ReturnType<typeof createMockStageDom>['host'],
  getExternal: () => ReturnType<typeof createMockStageDom>['stageRoot'],
  sessionScopeKey: string,
) {
  const harness: HookHarness = { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
  const getScrollHost = () => getHost() as unknown as HTMLElement;
  const getExternalDetailContainer = () => getExternal() as unknown as HTMLElement;
  let lastResult!: ReturnType<typeof useOsmatChatViewportStage>;

  const render = (contentVersion: number | string) => {
    harness.cursor = 0;
    harness.pendingEffects = [];
    activeHarness = harness;
    try {
      lastResult = useOsmatChatViewportStage({
        getScrollHost,
        getExternalDetailContainer,
        sessionScopeKey,
        hasItems: true,
        isLoading: false,
        contentVersion,
      });
    } finally {
      activeHarness = null;
    }
    for (const pending of harness.pendingEffects) {
      const prev = harness.effects[pending.index];
      if (!prev || depsChanged(prev.deps, pending.deps)) {
        prev?.cleanup?.();
        const cleanup = pending.create() || undefined;
        harness.effects[pending.index] = { deps: pending.deps, cleanup };
      }
    }
    return lastResult;
  };

  const unmount = () => {
    for (const eff of harness.effects) eff?.cleanup?.();
  };

  return { render, unmount, current: () => lastResult };
}

function stubDomGlobals() {
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('window', {
    matchMedia: () => ({ matches: true }),
    setTimeout,
    clearTimeout,
  });
}

afterEach(() => {
  resetScrollMapCacheForTest();
  vi.unstubAllGlobals();
});

describe('@osmat/web External Detail Panels & Host-Shift Viewport Continuity', () => {
  it('expands DETAIL_SCROLL_SELECTOR and defines external detail scope selectors', () => {
    for (const sel of ['.ah-swarm-board-list', '.ah-swarm-body', '.approval-details', '.ah-output-pre', '.ah-code-pre']) {
      expect(DETAIL_SCROLL_SELECTOR).toContain(sel);
    }
    expect(EXTERNAL_DETAIL_SCOPE_SELECTOR).toBe('.ah-swarm-panel, .ah-interventions');

    const swarmPanel = new FakeElement({ tag: 'section', classes: ['ah-swarm-panel'] });
    const interventions = new FakeElement({ tag: 'div', classes: ['ah-interventions'] });
    const composerDock = new FakeElement({ tag: 'div', classes: ['ah-composer-shell'] });
    const controlStrip = new FakeElement({ tag: 'div', classes: ['ah-context-strip'] });

    expect(isInExternalDetailScope(new FakeElement({ tag: 'button', parent: swarmPanel }))).toBe(true);
    expect(isInExternalDetailScope(new FakeElement({ tag: 'summary', parent: interventions }))).toBe(true);
    expect(isInExternalDetailScope(new FakeElement({ tag: 'button', parent: composerDock }))).toBe(false);
    expect(isInExternalDetailScope(new FakeElement({ tag: 'button', parent: controlStrip }))).toBe(false);
  });

  it('pauses live follow at the bottom edge when clicking Swarm or Approval disclosure controls and shows JumpToLatest during streaming', async () => {
    stubDomGlobals();
    const { host, stageRoot } = createMockStageDom({
      hostTop: 80,
      clientHeight: 500,
      scrollHeight: 1500,
      scrollTop: 1000,
      cards: [
        { id: 'm1', docTop: 950, height: 120 },
        { id: 'm2', docTop: 1090, height: 390 },
      ],
    });
    const mounted = mountViewportStage(() => host, () => stageRoot, 'ah:r1::ext-click');
    mounted.render(1);
    expect(host.scrollTop).toBe(1000);

    const swarmPanel = new FakeElement({ tag: 'section', classes: ['ah-swarm-panel'] });
    const swarmHead = new FakeElement({
      tag: 'button',
      classes: ['ah-swarm-head'],
      attrs: { 'aria-expanded': 'false' },
      parent: swarmPanel,
    });
    const swarmHeadLabel = new FakeElement({ tag: 'span', parent: swarmHead });

    // Clicking .ah-swarm-head (via child span) pauses live follow immediately at the bottom edge.
    stageRoot.dispatchCapture('click', swarmHeadLabel);

    // Stream 10 assistant chunks growing scrollHeight by 800px; reading position must hold and JumpToLatest appear.
    for (let i = 1; i <= 10; i++) {
      host.scrollHeight += 80;
      mounted.render(1 + i);
    }
    expect(host.scrollTop).toBe(1000);
    expect(mounted.render(12).showScrollToBottom).toBe(true);

    // Resume following and verify .ah-swarm-board > summary and AgentHubApprovalCard <summary> also pause live follow.
    for (const makeTarget of [
      () => {
        const board = new FakeElement({ tag: 'details', classes: ['ah-swarm-board'], parent: swarmPanel });
        return new FakeElement({ tag: 'summary', parent: board });
      },
      () => {
        const interventions = new FakeElement({ tag: 'div', classes: ['ah-interventions'] });
        const card = new FakeElement({ tag: 'section', classes: ['ah-approval-card'], parent: interventions });
        const details = new FakeElement({ tag: 'details', parent: card });
        return new FakeElement({ tag: 'summary', parent: details });
      },
    ]) {
      mounted.current().scrollToBottom();
      await Promise.resolve();
      host.scrollTop = host.scrollHeight - host.clientHeight;
      const pinnedTop = host.scrollTop;
      mounted.render(`resume-${pinnedTop}`);
      stageRoot.dispatchCapture('click', makeTarget());
      host.scrollHeight += 320;
      mounted.render(`stream-${pinnedTop}`);
      expect(host.scrollTop).toBe(pinnedTop);
      expect(mounted.render(`check-${pinnedTop}`).showScrollToBottom).toBe(true);
    }

    mounted.unmount();
    expect(stageRoot.listenerCount()).toBe(0);
  });

  it('pauses live follow on vertical overflow scroll in external detail panels, but ignores pure horizontal scroll', async () => {
    stubDomGlobals();
    const { host, stageRoot } = createMockStageDom({
      hostTop: 80,
      clientHeight: 500,
      scrollHeight: 1500,
      scrollTop: 1000,
      cards: [{ id: 'm1', docTop: 1020, height: 460 }],
    });
    const mounted = mountViewportStage(() => host, () => stageRoot, 'ah:r1::ext-scroll');
    mounted.render(1);

    const swarmPanel = new FakeElement({ tag: 'section', classes: ['ah-swarm-panel'] });
    const interventions = new FakeElement({ tag: 'div', classes: ['ah-interventions'] });

    // Pure horizontal scroll (no vertical overflow) must NOT pause live follow.
    const horizontalCodePre = new FakeElement({
      tag: 'pre',
      classes: ['ah-code-pre'],
      parent: interventions,
      scrollHeight: 120,
      clientHeight: 120,
    });
    stageRoot.dispatchCapture('scroll', horizontalCodePre);
    host.scrollHeight += 240;
    mounted.render(2);
    expect(host.scrollTop).toBe(host.scrollHeight - host.clientHeight);
    expect(mounted.render(3).showScrollToBottom).toBe(false);

    // Vertically overflowing external detail regions MUST pause live follow.
    const scrollableTargets = [
      new FakeElement({ tag: 'div', classes: ['ah-swarm-board-list'], parent: swarmPanel, scrollHeight: 420, clientHeight: 180 }),
      new FakeElement({ tag: 'div', classes: ['ah-swarm-body'], parent: swarmPanel, scrollHeight: 360, clientHeight: 152 }),
      new FakeElement({ tag: 'div', classes: ['approval-details'], parent: interventions, scrollHeight: 340, clientHeight: 140 }),
      new FakeElement({ tag: 'pre', classes: ['ah-output-pre'], parent: interventions, scrollHeight: 520, clientHeight: 160 }),
      new FakeElement({ tag: 'pre', classes: ['ah-code-pre'], parent: interventions, scrollHeight: 280, clientHeight: 120 }),
    ];

    for (const [idx, el] of scrollableTargets.entries()) {
      mounted.current().scrollToBottom();
      await Promise.resolve();
      host.scrollTop = host.scrollHeight - host.clientHeight;
      const pausedTop = host.scrollTop;
      mounted.render(`before-${idx}`);
      stageRoot.dispatchCapture('scroll', el);
      host.scrollHeight += 260;
      mounted.render(`after-${idx}`);
      expect(host.scrollTop).toBe(pausedTop);
      expect(mounted.render(`btn-${idx}`).showScrollToBottom).toBe(true);
    }

    mounted.unmount();
  });

  it('ignores button[aria-expanded] clicks inside AgentHubComposerDock and AgentHubControlStrip', () => {
    vi.stubGlobal('Element', FakeElement);
    const { host, stageRoot } = createMockStageDom({
      hostTop: 80,
      clientHeight: 500,
      scrollHeight: 1500,
      scrollTop: 1000,
      cards: [{ id: 'm1', docTop: 1020, height: 460 }],
    });
    const mounted = mountViewportStage(() => host, () => stageRoot, 'ah:r1::ext-ignore');
    mounted.render(1);

    const composerDock = new FakeElement({ tag: 'div', classes: ['remote-composer-dock', 'ah-composer-dock'] });
    const composerMenuBtn = new FakeElement({
      tag: 'button',
      classes: ['ah-model-picker-btn'],
      attrs: { 'aria-expanded': 'false' },
      parent: composerDock,
    });
    const controlStrip = new FakeElement({ tag: 'div', classes: ['ah-context-strip'] });
    const stripMenuBtn = new FakeElement({
      tag: 'button',
      attrs: { 'aria-expanded': 'false' },
      parent: controlStrip,
    });

    stageRoot.dispatchCapture('click', composerMenuBtn);
    host.scrollHeight += 200;
    mounted.render(2);
    expect(host.scrollTop).toBe(host.scrollHeight - host.clientHeight);

    stageRoot.dispatchCapture('click', stripMenuBtn);
    host.scrollHeight += 200;
    mounted.render(3);
    expect(host.scrollTop).toBe(host.scrollHeight - host.clientHeight);

    mounted.unmount();
  });

  it('compensates scrollTop when AgentHubSwarmPanel shifts host.top while paused, clamping so top anchor never scrolls above host.top', () => {
    vi.stubGlobal('Element', FakeElement);
    // Pure helper checks first.
    expect(compensateHostTopShift(500, 1200, 60, 100)).toBe(560);
    expect(compensateHostTopShift(500, 1200, 200, 40)).toBe(540);
    expect(compensateHostTopShift(500, 1200, 200, -15)).toBe(500);
    expect(compensateHostTopShift(540, 1000, -200, 0)).toBe(340);
    expect(compensateHostTopShift(100, 1000, -200, 0)).toBe(0);

    // End-to-end hook behavior across Swarm expand and collapse while paused.
    const { host, stageRoot } = createMockStageDom({
      hostTop: 100,
      clientHeight: 600,
      scrollHeight: 2000,
      scrollTop: 500,
      cards: [
        { id: 'm3', docTop: 100, height: 200 },
        { id: 'm4', docTop: 540, height: 180 }, // offset = +40px below host.top, screenTop = 140
        { id: 'm5', docTop: 740, height: 220 },
      ],
    });
    const mounted = mountViewportStage(() => host, () => stageRoot, 'ah:r1::swarm-shift');
    mounted.render(1);
    // Pause at scrollTop = 500 by scrolling up from live bottom.
    host.scrollTop = 500;
    mounted.current().keepHistoryPosition();
    expect(host.cardOffset('m4')).toBe(40);
    expect(host.cardScreenTop('m4')).toBe(140);

    // Expand Swarm panel by 180px: host.top shifts 100 -> 280, clientHeight 600 -> 420.
    // Full +180 would push m4 to offset -140 (above host.top); clamping limits shift to +40 so m4 stays at offset 0.
    host.shiftHostTop(280, 420);
    mounted.current().notifyStreamingFrame();
    expect(host.scrollTop).toBe(540);
    expect(host.cardOffset('m4')).toBe(0);

    // Collapse Swarm panel back (-180px): host.top shifts 280 -> 100, clientHeight 420 -> 600.
    // scrollTop compensates by -180 to 360, keeping m4 at the exact same screenTop (280) with zero jump.
    host.shiftHostTop(100, 600);
    mounted.current().notifyStreamingFrame();
    expect(host.scrollTop).toBe(360);
    expect(host.cardScreenTop('m4')).toBe(280);
    expect(host.cardOffset('m4')).toBe(180);

    // Expand Swarm panel by 100px (< m4's 180px offset): full +100 compensation keeps screenTop at 280 (0px jump).
    host.shiftHostTop(200, 500);
    mounted.current().notifyStreamingFrame();
    expect(host.scrollTop).toBe(460);
    expect(host.cardScreenTop('m4')).toBe(280);
    expect(host.cardOffset('m4')).toBe(80);

    mounted.unmount();
  });
});
