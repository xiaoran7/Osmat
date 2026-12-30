/**
 * Regression suite for Antigravity Swarm Panel (`AgentHubSwarmPanel.tsx`):
 * - Unified 7-phase classification across server & client (EN + ZH)
 * - `aria-current="true"` on the active member button
 * - Inline error feedback + Retry for fetch & switch failures, cleared on recovery
 * - Silent handling of `200 { swarm: null }`, `404`, and `AbortError`
 * - CSS focus rings, coarse-pointer 44px targets, and WCAG contrast tokens
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifySwarmMemberPhase } from '../../server/src/antigravity-swarm';
import type { RemoteRunnerInfo, RemoteSessionInfo } from '../src/lib/agenthubRemoteClient';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';

interface HookHarness {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps?: unknown[] }>;
  stateIdx: number;
  refIdx: number;
  callbackIdx: number;
  effects: Array<{ fn: () => void | (() => void); deps?: unknown[]; cleanup?: () => void }>;
  effectIdx: number;
  pendingEffects: number[];
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));
const mockFetchLoopback = vi.hoisted(() => vi.fn());

function depsEqual(a?: unknown[], b?: unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const hooks = {
    ...actual,
    useState(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateIdx++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      const setter = (next: unknown) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(h.states[idx]) : next;
      };
      return [h.states[idx], setter];
    },
    useRef(init: unknown) {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refIdx++;
      if (!(idx in h.refs)) h.refs[idx] = { current: init };
      return h.refs[idx];
    },
    useCallback(fn: unknown, deps: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useCallback(fn as never, deps);
      const idx = h.callbackIdx++;
      const prev = h.callbacks[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        h.callbacks[idx] = { fn, deps };
      }
      return h.callbacks[idx]!.fn;
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      return harnessBox.current ? fn() : actual.useMemo(fn, deps);
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = harnessBox.current;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.effectIdx++;
      const prev = h.effects[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        h.effects[idx] = { fn, deps, cleanup: prev?.cleanup };
        h.pendingEffects.push(idx);
      }
    },
  };
  return { ...hooks, useLayoutEffect: hooks.useEffect };
});

vi.mock('../src/state/productApiClient', () => ({
  fetchWithAndroidLoopbackAuth: (...args: unknown[]) => mockFetchLoopback(...args),
  resolveHubApiUrl: (p: string) => `http://127.0.0.1:4310${p}`,
}));

import {
  AgentHubSwarmPanel,
  classifySwarmPhase,
  type AgentHubSwarmPanelProps,
  type SwarmMemberInfo,
  type SwarmSnapshot,
} from '../src/components/AgentHubSwarmPanel';

const PanelFn = (AgentHubSwarmPanel as unknown as { type: (props: AgentHubSwarmPanelProps) => ReactElement | null }).type;

function createHarness(): HookHarness {
  return { states: [], refs: [], callbacks: [], stateIdx: 0, refIdx: 0, callbackIdx: 0, effects: [], effectIdx: 0, pendingEffects: [] };
}

function renderPanel(h: HookHarness, props: AgentHubSwarmPanelProps): ReactElement | null {
  harnessBox.current = h;
  h.stateIdx = 0;
  h.refIdx = 0;
  h.callbackIdx = 0;
  h.effectIdx = 0;
  h.pendingEffects = [];
  try {
    return PanelFn(props);
  } finally {
    harnessBox.current = null;
  }
}

function flushEffects(h: HookHarness): void {
  const indices = [...h.pendingEffects];
  h.pendingEffects = [];
  for (const idx of indices) {
    const rec = h.effects[idx];
    if (!rec) continue;
    rec.cleanup?.();
    const nextCleanup = rec.fn();
    rec.cleanup = typeof nextCleanup === 'function' ? nextCleanup : undefined;
  }
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  acc: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, acc);
    return acc;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) acc.push(el);
  if (el.props && 'children' in el.props) {
    findElements(el.props.children as ReactNode, predicate, acc);
  }
  return acc;
}

function extractText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (typeof node === 'object' && 'props' in node) {
    const props = (node as ReactElement<{ children?: ReactNode }>).props;
    return extractText(props.children);
  }
  return '';
}

function makeMember(name: string, phase: string, opts: Partial<SwarmMemberInfo> = {}): SwarmMemberInfo {
  return {
    name,
    conversationId: opts.conversationId ?? `00000000-0000-4000-8000-${name.slice(-12).padStart(12, '0')}`,
    role: opts.role ?? 'worker',
    desiredState: opts.desiredState ?? phase.toLowerCase(),
    phase,
    wakeMode: 'board',
    model: 'gemini-3-pro',
    killed: opts.killed ?? phase === 'KILLED',
    taskSummary: opts.taskSummary,
  };
}

function makeSevenPhaseSwarm(): SwarmSnapshot {
  return {
    swarmId: 'swarm-7',
    coordinatorConversationId: '11111111-1111-4111-8111-111111111111',
    title: 'Accessibility Swarm',
    backend: 'native',
    createdAt: '2026-12-10T10:00:00Z',
    goalTitle: 'Fix swarm panel accessibility',
    goalLine: 'Align phase badges and keyboard rings',
    members: [
      makeMember('worker_running', 'RUNNING', { conversationId: '11111111-1111-4111-8111-111111111111', role: 'worker' }),
      makeMember('worker_active', 'ACTIVE', { conversationId: '22222222-2222-4222-8222-222222222222' }),
      makeMember('worker_idle', 'IDLE', { conversationId: '33333333-3333-4333-8333-333333333333' }),
      makeMember('worker_ready', 'READY', { conversationId: '44444444-4444-4444-8444-444444444444' }),
      makeMember('worker_waiting', 'WAITING', { conversationId: '55555555-5555-4555-8555-555555555555' }),
      makeMember('worker_stopped', 'STOPPED', { conversationId: '66666666-6666-4666-8666-666666666666' }),
      makeMember('worker_killed', 'KILLED', { conversationId: '77777777-7777-4777-8777-777777777777', killed: true }),
    ],
    threads: [],
    board: [{ seq: 1, agent: 'worker_active', text: 'Auditing focus rings', time: '2026-12-10T10:01:00Z' }],
    totalBoardCount: 1,
    activeCount: 5,
  };
}

function makeBaseProps(overrides: Partial<AgentHubSwarmPanelProps> = {}): AgentHubSwarmPanelProps {
  const session: RemoteSessionInfo = {
    runnerId: 'runner-1',
    hubSessionId: 'hub-coord',
    providerSessionId: 'antigravity_00000000-0000-4000-8000-000000000099',
    workspacePath: '/repo/osmat',
    agent: 'antigravity',
    online: true,
  } as RemoteSessionInfo;
  const runner: RemoteRunnerInfo = {
    id: 'runner-1',
    name: 'Local Workstation',
    localDirect: true,
    candidates: [],
  } as unknown as RemoteRunnerInfo;
  return {
    sessions: [session],
    selectRemoteSession: vi.fn() as unknown as AgentHubGlobalStore['selectRemoteSession'],
    resumeCandidate: vi.fn(async () => 'hub-resumed') as unknown as AgentHubGlobalStore['resumeCandidate'],
    session,
    runner,
    isRemoteRunning: false,
    isEn: true,
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('AgentHubSwarmPanel phase parity, ARIA, inline errors, and contrast', () => {
  afterEach(() => {
    harnessBox.current = null;
    mockFetchLoopback.mockReset();
    vi.restoreAllMocks();
  });

  it('classifies all 7 server-produced phases identically in EN and ZH and sets aria-current="true" on the active member', () => {
    const swarm = makeSevenPhaseSwarm();
    const expected = [
      { name: 'worker_running', phase: 'RUNNING', killed: false, kind: 'working', dot: 'is-running', en: 'Working', zh: '执行中' },
      { name: 'worker_active', phase: 'ACTIVE', killed: false, kind: 'working', dot: 'is-running', en: 'Working', zh: '执行中' },
      { name: 'worker_idle', phase: 'IDLE', killed: false, kind: 'waiting', dot: 'is-waiting', en: 'Waiting', zh: '待命中' },
      { name: 'worker_ready', phase: 'READY', killed: false, kind: 'waiting', dot: 'is-waiting', en: 'Waiting', zh: '待命中' },
      { name: 'worker_waiting', phase: 'WAITING', killed: false, kind: 'waiting', dot: 'is-waiting', en: 'Waiting', zh: '待命中' },
      { name: 'worker_stopped', phase: 'STOPPED', killed: false, kind: 'stopped', dot: 'is-stopped', en: 'Stopped', zh: '已停止' },
      { name: 'worker_killed', phase: 'KILLED', killed: true, kind: 'ended', dot: 'is-killed', en: 'Ended', zh: '已结束' },
    ] as const;

    for (const item of expected) {
      expect(classifySwarmPhase({ killed: item.killed, phase: item.phase })).toBe(item.kind);
      expect(classifySwarmMemberPhase(item.killed, item.phase)).toBe(item.kind);
    }

    for (const isEn of [true, false]) {
      const h = createHarness();
      h.states[0] = swarm;
      h.states[1] = true;
      const tree = renderPanel(h, makeBaseProps({ isEn }));
      const memberButtons = findElements(
        tree,
        (el) => el.type === 'button' && String(el.props.className ?? '').includes('ah-swarm-member'),
      );
      expect(memberButtons).toHaveLength(7);

      for (const item of expected) {
        const btn = memberButtons.find((b) => extractText(b).includes(`@${item.name}`));
        expect(btn, `member button @${item.name}`).toBeDefined();
        const html = renderToStaticMarkup(btn!);
        expect(html).toContain(`ah-swarm-dot ${item.dot}`);
        expect(html).toContain(isEn ? item.en : item.zh);
        expect(btn!.props['aria-current']).toBeUndefined();
      }
    }

    // Active member receives aria-current="true" while others omit it
    const activeHarness = createHarness();
    activeHarness.states[0] = swarm;
    activeHarness.states[1] = true;
    const activeProps = makeBaseProps({
      session: {
        ...makeBaseProps().session,
        providerSessionId: 'antigravity_22222222-2222-4222-8222-222222222222',
      },
    });
    const activeTree = renderPanel(activeHarness, activeProps);
    const activeButtons = findElements(
      activeTree,
      (el) => el.type === 'button' && String(el.props.className ?? '').includes('ah-swarm-member'),
    );
    const currentBtn = activeButtons.find((b) => extractText(b).includes('@worker_active'));
    const otherBtn = activeButtons.find((b) => extractText(b).includes('@worker_idle'));
    expect(currentBtn?.props['aria-current']).toBe('true');
    expect(currentBtn?.props.disabled).toBe(true);
    expect(otherBtn?.props['aria-current']).toBeUndefined();
  });

  it('surfaces inline error with Retry on fetch HTTP 500 and network failure for an active swarm, and clears on retry success', async () => {
    const swarm = makeSevenPhaseSwarm();
    const h = createHarness();
    const props = makeBaseProps({ isEn: true });

    // Initial successful load
    mockFetchLoopback.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, swarm }),
    });
    renderPanel(h, props);
    flushEffects(h);
    await flushMicrotasks();

    // Expand panel and verify no error
    h.states[1] = true;
    let tree = renderPanel(h, props);
    expect(findElements(tree, (el) => el.props.role === 'alert')).toHaveLength(0);

    // Simulate HTTP 500 refresh failure via effect re-trigger or polling? Use a fresh fetch error via retry after network error:
    // Trigger poll interval callback directly by enabling isRemoteRunning
    const timers: Array<() => void> = [];
    vi.stubGlobal('window', {
      setInterval: (cb: () => void) => {
        timers.push(cb);
        return 1;
      },
      clearInterval: vi.fn(),
    });
    renderPanel(h, { ...props, isRemoteRunning: true });
    flushEffects(h);
    expect(timers.length).toBeGreaterThan(0);

    // 1. Non-404 HTTP 500 error shows inline alert + Retry
    mockFetchLoopback.mockResolvedValueOnce({ ok: false, status: 500 });
    timers[0]!();
    await flushMicrotasks();
    tree = renderPanel(h, { ...props, isRemoteRunning: true });
    const alerts500 = findElements(tree, (el) => el.props.role === 'alert');
    expect(alerts500).toHaveLength(1);
    expect(extractText(alerts500[0])).toContain('Could not refresh swarm status');

    // 2. Clicking Retry triggers fetchSwarm; network error keeps alert visible
    mockFetchLoopback.mockRejectedValueOnce(new Error('network down'));
    const retryBtn1 = findElements(
      alerts500[0],
      (el) => el.type === 'button' && String(el.props.className ?? '').includes('ah-swarm-error-retry'),
    )[0]!;
    (retryBtn1.props.onClick as () => void)();
    await flushMicrotasks();
    tree = renderPanel(h, { ...props, isRemoteRunning: true });
    const alertsNet = findElements(tree, (el) => el.props.role === 'alert');
    expect(alertsNet).toHaveLength(1);

    // 3. Successful retry clears inline error
    mockFetchLoopback.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, swarm }),
    });
    const retryBtn2 = findElements(
      alertsNet[0],
      (el) => el.type === 'button' && String(el.props.className ?? '').includes('ah-swarm-error-retry'),
    )[0]!;
    (retryBtn2.props.onClick as () => void)();
    await flushMicrotasks();
    tree = renderPanel(h, { ...props, isRemoteRunning: true });
    expect(findElements(tree, (el) => el.props.role === 'alert')).toHaveLength(0);
  });

  it('surfaces inline error with Retry on switch failures (missing runner, empty resume, thrown error) and clears on successful retry', async () => {
    const swarm = makeSevenPhaseSwarm();
    const h = createHarness();
    h.states[0] = swarm;
    h.states[1] = true;

    // 1. Missing runner
    const noRunnerProps = makeBaseProps({ runner: null, isEn: true });
    let tree = renderPanel(h, noRunnerProps);
    let activeMemberBtn = findElements(
      tree,
      (el) => el.type === 'button' && extractText(el).includes('@worker_active'),
    )[0]!;
    await (activeMemberBtn.props.onClick as () => Promise<void>)();
    await flushMicrotasks();
    tree = renderPanel(h, noRunnerProps);
    let alerts = findElements(tree, (el) => el.props.role === 'alert');
    expect(alerts).toHaveLength(1);
    expect(extractText(alerts[0])).toContain('Could not switch to @worker_active');

    // 2. resumeCandidate returns empty
    const emptyResume = vi.fn(async () => undefined) as unknown as AgentHubGlobalStore['resumeCandidate'];
    const emptyProps = makeBaseProps({ resumeCandidate: emptyResume, isEn: false });
    tree = renderPanel(h, emptyProps);
    const retryEmpty = findElements(tree, (el) => el.type === 'button' && String(el.props.className ?? '').includes('ah-swarm-error-retry'))[0]!;
    await (retryEmpty.props.onClick as () => Promise<void>)();
    await flushMicrotasks();
    tree = renderPanel(h, emptyProps);
    alerts = findElements(tree, (el) => el.props.role === 'alert');
    expect(alerts).toHaveLength(1);
    expect(extractText(alerts[0])).toContain('无法切换到 @worker_active');

    // 3. resumeCandidate throws
    const throwResume = vi.fn(async () => {
      throw new Error('runner offline');
    }) as unknown as AgentHubGlobalStore['resumeCandidate'];
    const throwProps = makeBaseProps({ resumeCandidate: throwResume, isEn: true });
    tree = renderPanel(h, throwProps);
    activeMemberBtn = findElements(
      tree,
      (el) => el.type === 'button' && extractText(el).includes('@worker_active'),
    )[0]!;
    await (activeMemberBtn.props.onClick as () => Promise<void>)();
    await flushMicrotasks();
    tree = renderPanel(h, throwProps);
    alerts = findElements(tree, (el) => el.props.role === 'alert');
    expect(alerts).toHaveLength(1);

    // 4. Retry succeeds -> selects session and clears error
    const selectRemoteSession = vi.fn() as unknown as AgentHubGlobalStore['selectRemoteSession'];
    const okResume = vi.fn(async () => 'hub-worker-active') as unknown as AgentHubGlobalStore['resumeCandidate'];
    const okProps = makeBaseProps({ resumeCandidate: okResume, selectRemoteSession, isEn: true });
    tree = renderPanel(h, okProps);
    const retryOk = findElements(tree, (el) => el.type === 'button' && String(el.props.className ?? '').includes('ah-swarm-error-retry'))[0]!;
    await (retryOk.props.onClick as () => Promise<void>)();
    await flushMicrotasks();
    expect(selectRemoteSession).toHaveBeenCalledWith('runner-1', 'hub-worker-active');
    tree = renderPanel(h, okProps);
    expect(findElements(tree, (el) => el.props.role === 'alert')).toHaveLength(0);
  });

  it('stays completely silent on 200 { swarm: null }, 404, and intentional AbortError cancellations', async () => {
    const props = makeBaseProps();

    // 200 { swarm: null }
    const hNull = createHarness();
    mockFetchLoopback.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, swarm: null }),
    });
    renderPanel(hNull, props);
    flushEffects(hNull);
    await flushMicrotasks();
    expect(renderPanel(hNull, props)).toBeNull();
    expect(hNull.states[3]).toBeNull();

    // 404
    const h404 = createHarness();
    mockFetchLoopback.mockResolvedValueOnce({ ok: false, status: 404 });
    renderPanel(h404, props);
    flushEffects(h404);
    await flushMicrotasks();
    expect(renderPanel(h404, props)).toBeNull();
    expect(h404.states[3]).toBeNull();

    // AbortError on an active swarm stays silent
    const hAbort = createHarness();
    hAbort.states[0] = makeSevenPhaseSwarm();
    hAbort.states[1] = true;
    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    mockFetchLoopback.mockRejectedValueOnce(abortErr);
    renderPanel(hAbort, props);
    flushEffects(hAbort);
    await flushMicrotasks();
    expect(hAbort.states[3]).toBeNull();
  });

  it('defines inset focus-visible rules, 44px coarse targets, and full-opacity inactive dots in ux-v269.css', () => {
    const css = readFileSync(resolve(process.cwd(), 'apps/web/src/styles/ux-v269.css'), 'utf8');
    const section = css.slice(css.indexOf('/* 7. Antigravity Swarm'));

    // Inset focus-visible on all interactive controls
    for (const sel of [
      '.ah-swarm-head:focus-visible',
      '.ah-swarm-back-btn:focus-visible',
      '.ah-swarm-member:focus-visible',
      '.ah-swarm-board > summary:focus-visible',
      '.ah-swarm-error-retry:focus-visible',
    ]) {
      expect(section).toContain(sel);
    }
    expect(section).toContain('outline-offset: -2px');

    // No opacity: 0.5 on inactive dots
    expect(section).not.toMatch(/\.ah-swarm-dot\.(is-killed|is-stopped)[^}]*opacity\s*:\s*0\.5/);

    // Coarse-pointer 44px targets include member and board summary
    const coarseMatch = /@media\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\}/.exec(section);
    expect(coarseMatch).not.toBeNull();
    expect(coarseMatch![1]).toContain('.ah-swarm-head');
    expect(coarseMatch![1]).toContain('.ah-swarm-back-btn');
    expect(coarseMatch![1]).toContain('.ah-swarm-member');
    expect(coarseMatch![1]).toContain('.ah-swarm-board > summary');
    expect(coarseMatch![1]).toContain('min-height: 44px');

    // WCAG 1.4.11 (>= 3.0:1) for inactive dots & WCAG 1.4.3 (>= 4.5:1) for error notice in light & dark themes
    const srgb = (hex: string): [number, number, number] => [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    ];
    const blend = (fg: [number, number, number], alpha: number, bg: [number, number, number]): [number, number, number] => [
      Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
      Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
      Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
    ];
    const lum = ([r, g, b]: [number, number, number]): number => {
      const ch = [r, g, b].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
    };
    const contrast = (a: [number, number, number], b: [number, number, number]): number => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
      return (hi! + 0.05) / (lo! + 0.05);
    };

    const themes = [
      {
        name: 'light',
        muted: srgb('#556275'),
        surface: srgb('#ffffff'),
        well: srgb('#edf1f7'),
        step1: srgb('#f2f5fa'),
        dangerInk: srgb('#b82d37'),
        dangerTint: { rgb: [201, 66, 75] as [number, number, number], a: 0.1 },
      },
      {
        name: 'dark',
        muted: srgb('#94a3b8'),
        surface: srgb('#161c29'),
        well: srgb('#111622'),
        step1: srgb('#141a26'),
        dangerInk: srgb('#ff8c91'),
        dangerTint: { rgb: [255, 118, 124] as [number, number, number], a: 0.15 },
      },
    ];
    for (const t of themes) {
      expect(contrast(t.muted, t.surface), `${t.name} stopped dot`).toBeGreaterThanOrEqual(3.0);
      expect(contrast(t.muted, t.well), `${t.name} killed dot`).toBeGreaterThanOrEqual(3.0);
      const errBg = blend(t.dangerTint.rgb, t.dangerTint.a, t.step1);
      expect(contrast(t.dangerInk, errBg), `${t.name} inline error text`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
