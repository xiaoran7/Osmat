/**
 * Behavioral WCAG 2.2 Accessibility Regression Tests for Roving Selection & ARIA States
 * (`a11y-roving-selection-and-states.test.ts`).
 * Covers SC 2.1.1 (Keyboard) and SC 4.1.2 (Name, Role, Value) across:
 * - `resolveRovingTabIndex` and `handleRovingSelectionKeyDown` in `useAccessibleOverlay.ts`
 * - `ComposerRemoteTargetPicker` (Workstations & Remote agent radiogroups)
 * - `ComposerRemoteAgentPopover` (grouped listbox single-step navigation & Escape focus restoration)
 * - `ModelProviderProfileBar` (saved provider profiles listbox, `busy`, and `isNewDraft`)
 * - `PlatformAccountPanel` (Account Password `aria-expanded` & `aria-controls` -> `<form id>`)
 * Author: Tanner
 */
import type { Context } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface EffectRecord {
  deps?: unknown[];
  cb: () => void | (() => void);
  cleanup?: () => void;
  pending: boolean;
}

interface HookHarness {
  locale: 'zh' | 'en';
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectRecord[];
  stateCursor: number;
  refCursor: number;
  effectCursor: number;
}

const harnessBox = vi.hoisted(() => ({ current: null as HookHarness | null }));
const platformGatewayState = vi.hoisted(() => ({
  account: null as Record<string, unknown> | null,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(prev[i], v));
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const scheduleEffect = (cb: () => void | (() => void), deps?: unknown[]) => {
    const h = harnessBox.current;
    if (!h) return actual.useEffect(cb, deps);
    const idx = h.effectCursor++;
    const prev = h.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      h.effects[idx] = { deps, cb, cleanup: prev?.cleanup, pending: true };
    }
  };
  return {
    ...actual,
    memo: <T,>(comp: T) => comp,
    useState: <T,>(init: T | (() => T)) => {
      const h = harnessBox.current;
      if (!h) return actual.useState(init);
      const idx = h.stateCursor++;
      if (!(idx in h.states)) h.states[idx] = typeof init === 'function' ? (init as () => T)() : init;
      const setState = (next: T | ((prev: T) => T)) => {
        h.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(h.states[idx] as T) : next;
      };
      return [h.states[idx] as T, setState] as const;
    },
    useRef: <T,>(init: T) => {
      const h = harnessBox.current;
      if (!h) return actual.useRef(init);
      const idx = h.refCursor++;
      if (!h.refs[idx]) h.refs[idx] = { current: init };
      return h.refs[idx] as { current: T };
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useMemo: <T,>(fn: () => T, deps?: unknown[]) => (harnessBox.current ? fn() : actual.useMemo(fn, deps)),
    useDeferredValue: <T,>(val: T) => val,
    useSyncExternalStore: <T,>(_sub: () => () => void, snap: () => T) => snap(),
    useId: () => (harnessBox.current ? ':r-a11y:' : actual.useId()),
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
    useContext: <T,>(ctx: Context<T>) => {
      const h = harnessBox.current;
      if (!h) return actual.useContext(ctx);
      if (ctx === (I18nContext as unknown as Context<T>)) {
        const catalog = getMessages(h.locale);
        return { locale: h.locale, t: catalog, m: catalog, setLocale: () => {} } as unknown as T;
      }
      return (ctx as unknown as { _currentValue: T })._currentValue;
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return { ...actual, createPortal: (node: unknown) => node };
});

vi.mock('../src/lib/platformGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/platformGateway')>();
  return {
    ...actual,
    usePlatformGateway: () => ({
      account: platformGatewayState.account,
      setAccount: vi.fn(),
      refreshAccount: vi.fn(async () => {}),
      signOut: vi.fn(async () => {}),
    }),
    fetchPlatformWebSessions: vi.fn(async () => []),
  };
});

import { ComposerRemoteAgentPopover, ComposerRemoteTargetPicker } from '../src/components/ComposerRemoteTargetPicker';
import { ModelProviderProfileBar } from '../src/components/ModelProviderProfileBar';
import { PlatformAccountPanel } from '../src/components/PlatformAccountPanel';
import { SidebarAgentHubPanel } from '../src/components/SidebarAgentHubPanel';
import { SidebarVirtualList } from '../src/components/SidebarVirtualList';
import { I18nContext, getMessages } from '../src/i18n/messages';
import type { RemoteRunnerInfo } from '../src/lib/agenthubRemoteClient';
import type { ModelProviderProfile } from '../src/state/modelProviderProfiles';
import type { AgentHubGlobalStore } from '../src/state/useAgentHubStore';
import type { OsmatProductStore } from '../src/types/product';
import { handleRovingSelectionKeyDown, resolveRovingTabIndex } from '../src/utils/useAccessibleOverlay';
import {
  attachRef,
  collectElements,
  findElement,
  makeLocalActions,
  makeLocalSession,
  type AnyEl,
} from './a11y-sidebar-test-helpers';

class RovingDomNode {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  readonly children: RovingDomNode[] = [];
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  parentElement: RovingDomNode | null = null;
  isConnected = true;
  disabled = false;
  hidden = false;
  focusCalls = 0;
  clickCalls = 0;

  constructor(tag: string, attrs: Record<string, string> = {}, disabled = false) {
    this.tagName = tag.toUpperCase();
    this.disabled = disabled;
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }
  get tabIndex(): number {
    const raw = this.attrs.get('tabindex');
    return raw !== undefined ? Number(raw) : -1;
  }
  append(...nodes: RovingDomNode[]): this {
    for (const n of nodes) {
      n.parentElement = this;
      this.children.push(n);
    }
    return this;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    if (name === 'disabled') return this.disabled;
    return this.attrs.has(name);
  }
  contains(target: unknown): boolean {
    return target === this || this.children.some((c) => c.contains(target));
  }
  closest(selector: string): RovingDomNode | null {
    const roleMatch = selector.match(/^\[role="([^"]+)"\]$/);
    let cur: RovingDomNode | null = this;
    while (cur) {
      if (roleMatch && cur.getAttribute('role') === roleMatch[1]) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector: string): RovingDomNode[] {
    const out: RovingDomNode[] = [];
    const visit = (node: RovingDomNode) => {
      for (const child of node.children) {
        if (matchesRovingSelector(child, selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }
  querySelector(selector: string): RovingDomNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  focus(): void {
    this.focusCalls += 1;
    if (typeof document !== 'undefined') {
      (document as unknown as { activeElement: unknown }).activeElement = this;
    }
  }
  click(): void {
    this.clickCalls += 1;
  }
  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, cb: (ev: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(cb);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatch(type: string, ev: unknown): void {
    for (const cb of [...(this.listeners.get(type) ?? [])]) cb(ev);
  }
  getBoundingClientRect() {
    return { left: 40, top: 600, right: 160, bottom: 632, width: 120, height: 32 };
  }
}

function matchesRovingSelector(node: RovingDomNode, selector: string): boolean {
  return selector.split(',').some((raw) => {
    const s = raw.trim();
    if (s.includes(':not([disabled])') || s.includes(':not(:disabled)')) {
      if (node.disabled) return false;
    }
    const clean = s.replace(/:not\(\[disabled\]\)/g, '').replace(/:not\(:disabled\)/g, '');
    if (clean === '[role="radio"]') return node.getAttribute('role') === 'radio';
    if (clean === '[role="option"]') return node.getAttribute('role') === 'option';
    if (clean.startsWith('button')) {
      if (node.tagName !== 'BUTTON') return false;
      const attrMatch = clean.match(/\[([^=\]]+)="([^"]+)"\]/);
      if (attrMatch) return node.getAttribute(attrMatch[1]!) === attrMatch[2];
      return true;
    }
    return false;
  });
}

function installRovingDocument() {
  const body = new RovingDomNode('body');
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const doc = {
    body,
    documentElement: { style: {} },
    activeElement: body as unknown,
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: unknown) => void) => {
      listeners.get(type)?.delete(fn);
    },
  };
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', {
    innerWidth: 1440,
    innerHeight: 900,
    visualViewport: { width: 1440, height: 900, offsetTop: 0, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  return doc;
}

function createRovingKeyEvent(
  key: string,
  currentTarget: RovingDomNode,
  target: RovingDomNode,
  extra: Record<string, unknown> = {},
) {
  const ev = {
    key,
    currentTarget,
    target,
    defaultPrevented: false,
    preventDefault: vi.fn(() => { ev.defaultPrevented = true; }),
    stopPropagation: vi.fn(),
    nativeEvent: { isComposing: false, keyCode: 0 },
    ...extra,
  };
  return ev;
}

function buildNodesFromButtons(containerRole: string, buttons: AnyEl[]) {
  const container = new RovingDomNode('div', { role: containerRole });
  const nodes = buttons.map((btn) => {
    const attrs: Record<string, string> = {};
    if (btn.props.role) attrs.role = String(btn.props.role);
    if (btn.props.tabIndex !== undefined) attrs.tabindex = String(btn.props.tabIndex);
    if (btn.props['aria-checked'] !== undefined) attrs['aria-checked'] = String(btn.props['aria-checked']);
    if (btn.props['aria-selected'] !== undefined) attrs['aria-selected'] = String(btn.props['aria-selected']);
    const node = new RovingDomNode('button', attrs, Boolean(btn.props.disabled));
    container.append(node);
    return node;
  });
  return { container, nodes };
}

function createHarness(locale: 'zh' | 'en' = 'en'): HookHarness {
  return { locale, states: [], refs: [], effects: [], stateCursor: 0, refCursor: 0, effectCursor: 0 };
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  const prev = harnessBox.current;
  harnessBox.current = h;
  h.stateCursor = 0;
  h.refCursor = 0;
  h.effectCursor = 0;
  try {
    return fn();
  } finally {
    harnessBox.current = prev;
  }
}

function flushEffects(h: HookHarness): void {
  for (const eff of h.effects) {
    if (!eff.pending) continue;
    eff.pending = false;
    eff.cleanup?.();
    const res = eff.cb();
    eff.cleanup = typeof res === 'function' ? res : undefined;
  }
}

function unmountHarness(h: HookHarness): void {
  for (const eff of h.effects) {
    eff.cleanup?.();
    eff.cleanup = undefined;
  }
}

function makeRunner(id: string, overrides: Partial<RemoteRunnerInfo> = {}): RemoteRunnerInfo {
  return {
    id,
    deviceName: id,
    online: true,
    workspaces: [`ws-${id}`],
    workspaceLabels: { [`ws-${id}`]: `/work/${id}` },
    availableAgents: [
      { id: 'claude_code', label: 'Claude Code', available: true, launchable: true },
      { id: 'codex', label: 'Codex', available: false, launchable: false, reason: 'binary_not_found' },
      { id: 'opencode', label: 'OpenCode', available: true, launchable: true },
    ],
    remoteFsSupported: true,
    ...overrides,
  } as RemoteRunnerInfo;
}

afterEach(() => {
  harnessBox.current = null;
  platformGatewayState.account = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('resolveRovingTabIndex & handleRovingSelectionKeyDown', () => {
  it('assigns tabIndex 0 to active enabled option and falls back to first enabled option', () => {
    const activeItems = [{ active: false }, { active: true }, { active: false }];
    expect(activeItems.map((_, i) => resolveRovingTabIndex(activeItems, i))).toEqual([-1, 0, -1]);

    const noneActive = [{ disabled: true }, { active: false }, { active: false }];
    expect(noneActive.map((_, i) => resolveRovingTabIndex(noneActive, i))).toEqual([-1, 0, -1]);

    const activeDisabled = [{ active: true, disabled: true }, { active: false }, { active: false }];
    expect(activeDisabled.map((_, i) => resolveRovingTabIndex(activeDisabled, i))).toEqual([-1, 0, -1]);

    const allDisabled = [{ disabled: true }, { disabled: true }];
    expect(allDisabled.map((_, i) => resolveRovingTabIndex(allDisabled, i))).toEqual([-1, -1]);
    expect(resolveRovingTabIndex([], 0)).toBe(-1);
  });

  it('wraps radiogroup arrows across enabled radios, skips disabled items, and guards IME', () => {
    installRovingDocument();
    const group = new RovingDomNode('div', { role: 'radiogroup' });
    const r0 = new RovingDomNode('button', { role: 'radio', 'aria-checked': 'true' });
    const r1 = new RovingDomNode('button', { role: 'radio', 'aria-checked': 'false' }, true);
    const r2 = new RovingDomNode('button', { role: 'radio', 'aria-checked': 'false' });
    group.append(r0, r1, r2);
    r0.focus();

    const evRight = createRovingKeyEvent('ArrowRight', group, r0);
    expect(handleRovingSelectionKeyDown(evRight as never, { mode: 'radiogroup' })).toBe(true);
    expect(evRight.preventDefault).toHaveBeenCalledTimes(1);
    expect(r2.focusCalls).toBe(1);
    expect(r2.clickCalls).toBe(1);
    expect(r1.focusCalls).toBe(0);

    const evWrap = createRovingKeyEvent('ArrowDown', group, r2);
    expect(handleRovingSelectionKeyDown(evWrap as never, { mode: 'radiogroup' })).toBe(true);
    expect(r0.focusCalls).toBe(2);
    expect(r0.clickCalls).toBe(1);

    // IME composition guards: isComposing, Process, keyCode 229
    for (const imeExtra of [
      { isComposing: true },
      { key: 'Process' },
      { keyCode: 229, nativeEvent: { isComposing: false, keyCode: 229 } },
    ]) {
      const evIme = createRovingKeyEvent('ArrowRight', group, r0, imeExtra);
      expect(handleRovingSelectionKeyDown(evIme as never, { mode: 'radiogroup' })).toBe(false);
      expect(evIme.preventDefault).not.toHaveBeenCalled();
    }
  });

  it('navigates listbox options without clicking and preserves Enter/Space activation', () => {
    installRovingDocument();
    const list = new RovingDomNode('div', { role: 'listbox' });
    const o0 = new RovingDomNode('button', { role: 'option', 'aria-selected': 'true' });
    const o1 = new RovingDomNode('button', { role: 'option', 'aria-selected': 'false' });
    const o2 = new RovingDomNode('button', { role: 'option', 'aria-selected': 'false' });
    list.append(o0, o1, o2);
    o0.focus();

    const evEnd = createRovingKeyEvent('End', list, o0);
    expect(handleRovingSelectionKeyDown(evEnd as never, { mode: 'listbox' })).toBe(true);
    expect(evEnd.preventDefault).toHaveBeenCalledTimes(1);
    expect(o2.focusCalls).toBe(1);
    expect(o2.clickCalls).toBe(0);

    const evHome = createRovingKeyEvent('Home', list, o2);
    expect(handleRovingSelectionKeyDown(evHome as never, { mode: 'listbox' })).toBe(true);
    expect(o0.focusCalls).toBe(2);

    for (const key of ['Enter', ' ', 'Escape']) {
      const evPassthrough = createRovingKeyEvent(key, list, o0);
      expect(handleRovingSelectionKeyDown(evPassthrough as never, { mode: 'listbox' })).toBe(false);
      expect(evPassthrough.preventDefault).not.toHaveBeenCalled();
    }
  });
});

describe('ComposerRemoteTargetPicker & ComposerRemoteAgentPopover roving focus', () => {
  it('supports roving tabIndex and arrow selection in Workstations and Remote agent radiogroups', () => {
    installRovingDocument();
    const rA = makeRunner('runner-a', { deviceName: 'Alpha' });
    const rB = makeRunner('runner-b', { deviceName: 'Beta' });
    const onSelectTarget = vi.fn();
    const store = { hostCapabilities: { platform: 'web' }, connectionMode: 'local' } as unknown as OsmatProductStore;
    const agentHub = {
      configured: true,
      runners: [rA, rB],
      onlineRunners: [rA, rB],
      verifiedLocalRunnerId: null,
    } as unknown as AgentHubGlobalStore;

    const h = createHarness('en');
    let tree = renderWithHarness(h, () =>
      ComposerRemoteTargetPicker({
        store,
        agentHub,
        currentTarget: { runnerId: 'runner-a', runnerName: 'Alpha', workspacePath: 'ws-runner-a', label: 'proj-a', agentType: 'claude_code' },
        isEn: true,
        onSelectTarget,
        onBrowseRemoteFolder: vi.fn(),
        onOpenGatewaySettings: vi.fn(),
        onClose: vi.fn(),
      }),
    );

    const groups = collectElements(tree, (el) => el.props.role === 'radiogroup');
    expect(groups).toHaveLength(2);
    const [wsGroup, agentGroup] = groups as [AnyEl, AnyEl];

    // Workstations radiogroup: only active workstation has tabIndex 0
    const wsRadios = collectElements(wsGroup, (el) => el.type === 'button' && el.props.role === 'radio');
    expect(wsRadios.map((el) => el.props.tabIndex)).toEqual([0, -1]);

    const wsDom = buildNodesFromButtons('radiogroup', wsRadios);
    wsDom.nodes[0]!.focus();
    const wsRight = createRovingKeyEvent('ArrowRight', wsDom.container, wsDom.nodes[0]!);
    (wsGroup.props.onKeyDown as (ev: unknown) => void)(wsRight);
    expect(wsRight.preventDefault).toHaveBeenCalledTimes(1);
    expect(wsDom.nodes[1]!.focusCalls).toBe(1);

    // Re-render reflects Beta as active workstation
    tree = renderWithHarness(h, () =>
      ComposerRemoteTargetPicker({
        store,
        agentHub,
        currentTarget: { runnerId: 'runner-b', runnerName: 'Beta', workspacePath: 'ws-runner-b', label: 'proj-b', agentType: 'claude_code' },
        isEn: true,
        onSelectTarget,
        onBrowseRemoteFolder: vi.fn(),
        onOpenGatewaySettings: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    const updatedGroups = collectElements(tree, (el) => el.props.role === 'radiogroup');
    const updatedWsRadios = collectElements(updatedGroups[0]!, (el) => el.type === 'button' && el.props.role === 'radio');
    expect(updatedWsRadios.map((el) => el.props.tabIndex)).toEqual([-1, 0]);

    // Remote agent radiogroup: skips disabled unavailable Codex and selects OpenCode
    const agentRadios = collectElements(updatedGroups[1]!, (el) => el.type === 'button' && el.props.role === 'radio');
    expect(agentRadios.map((el) => Boolean(el.props.disabled))).toEqual([false, true, false]);
    expect(agentRadios.map((el) => el.props.tabIndex)).toEqual([0, -1, -1]);

    const agentDom = buildNodesFromButtons('radiogroup', agentRadios);
    agentDom.nodes[0]!.focus();
    const agentRight = createRovingKeyEvent('ArrowRight', agentDom.container, agentDom.nodes[0]!);
    (updatedGroups[1]!.props.onKeyDown as (ev: unknown) => void)(agentRight);
    expect(agentRight.preventDefault).toHaveBeenCalledTimes(1);
    expect(agentDom.nodes[1]!.focusCalls).toBe(0);
    expect(agentDom.nodes[2]!.focusCalls).toBe(1);
    expect(onSelectTarget).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 'runner-b', agentType: 'opencode' }));
  });

  it('moves focus once per arrow key in ComposerRemoteAgentPopover listbox and preserves Escape restoration', () => {
    installRovingDocument();
    const triggerBtn = new RovingDomNode('button');
    const anchorRef = { current: triggerBtn as unknown as HTMLElement };
    const onClose = vi.fn();
    const rRemote = makeRunner('runner-1', { deviceName: 'Workstation' });

    const h = createHarness('en');
    const renderPopover = () =>
      renderWithHarness(h, () =>
        ComposerRemoteAgentPopover({
          runners: [rRemote],
          localAgents: [
            { id: 'osmat', label: 'Osmat', available: true } as OsmatProductStore['agents'][number],
            { id: 'codex', label: 'Codex Local', available: false } as OsmatProductStore['agents'][number],
          ],
          currentRunnerId: undefined,
          currentAgentId: 'osmat',
          desktop: true,
          isEn: true,
          isMobile: false,
          anchorRef,
          onSelectRemote: vi.fn(),
          onSelectLocal: vi.fn(),
          onClose,
        }),
      );

    let tree = renderPopover();
    const dialogEl = findElement(tree, (el) => el.props.role === 'dialog');
    let listboxEl = findElement(tree, (el) => el.props.role === 'listbox');
    const options = collectElements(listboxEl, (el) => el.type === 'button' && el.props.role === 'option');
    // Strictly one option across all groups has tabIndex 0
    expect(options.filter((el) => el.props.tabIndex === 0)).toHaveLength(1);
    expect(options[0]?.props.tabIndex).toBe(0);

    const dialogNode = new RovingDomNode('div', { role: 'dialog', tabindex: '-1' });
    const { container: lbNode, nodes: optNodes } = buildNodesFromButtons('listbox', options);
    dialogNode.append(lbNode);
    attachRef(dialogEl, dialogNode as never);
    flushEffects(h);
    // Re-render once boxStyle is measured so useComposerPopoverFocus attaches its keydown listener
    tree = renderPopover();
    listboxEl = findElement(tree, (el) => el.props.role === 'listbox');
    flushEffects(h);

    // Focus first enabled option and fire ArrowDown through listbox then dialog listener (no double-step!)
    optNodes[0]!.focus();
    const evDown = createRovingKeyEvent('ArrowDown', lbNode, optNodes[0]!);
    (listboxEl!.props.onKeyDown as (ev: unknown) => void)(evDown);
    expect(evDown.defaultPrevented).toBe(true);
    dialogNode.dispatch('keydown', evDown);
    // Skips disabled local codex (index 1) and lands once on runner-1 claude_code (index 2)
    expect(optNodes[1]!.focusCalls).toBe(0);
    expect(optNodes[2]!.focusCalls).toBe(1);

    // Escape is not swallowed by listbox and triggers useComposerPopoverFocus dismissal + trigger focus restore
    const evEsc = createRovingKeyEvent('Escape', lbNode, optNodes[2]!);
    (listboxEl!.props.onKeyDown as (ev: unknown) => void)(evEsc);
    expect(evEsc.defaultPrevented).toBe(false);
    dialogNode.dispatch('keydown', evEsc);
    expect(onClose).toHaveBeenCalledTimes(1);
    unmountHarness(h);
    expect(triggerBtn.focusCalls).toBe(1);
  });
});

describe('ModelProviderProfileBar roving focus, busy & isNewDraft', () => {
  const profiles: ModelProviderProfile[] = [
    { id: 'p1', name: 'OpenAI', presetId: 'openai', baseUrl: 'https://api.openai.com/v1', hasApiKey: true, apiKeyMasked: 'sk-...1' } as ModelProviderProfile,
    { id: 'p2', name: 'Anthropic', presetId: 'anthropic', baseUrl: 'https://api.anthropic.com', hasApiKey: true, apiKeyMasked: 'sk-...2' } as ModelProviderProfile,
  ];

  it('exposes roving tabIndex, falls back to first profile on isNewDraft, and blocks navigation when busy', () => {
    installRovingDocument();
    const onSelectProfile = vi.fn();

    const normalTree = ModelProviderProfileBar({
      profiles,
      activeProfileId: 'p1',
      editingProfileId: 'p2',
      selectedPresetId: 'anthropic',
      isNewDraft: false,
      busy: false,
      isEn: true,
      onSelectProfile,
      onNewProfile: vi.fn(),
      onDuplicateProfile: vi.fn(),
      onDeleteProfile: vi.fn(),
      onSelectPreset: vi.fn(),
    });
    const listbox = findElement(normalTree, (el) => el.props.role === 'listbox')!;
    const opts = collectElements(listbox, (el) => el.type === 'button' && el.props.role === 'option');
    expect(opts.map((el) => el.props.tabIndex)).toEqual([-1, 0]);

    const dom = buildNodesFromButtons('listbox', opts);
    dom.nodes[1]!.focus();
    const evUp = createRovingKeyEvent('ArrowUp', dom.container, dom.nodes[1]!);
    (listbox.props.onKeyDown as (ev: unknown) => void)(evUp);
    expect(evUp.preventDefault).toHaveBeenCalledTimes(1);
    expect(dom.nodes[0]!.focusCalls).toBe(1);
    expect(onSelectProfile).not.toHaveBeenCalled();

    // isNewDraft assigns tabIndex 0 to first enabled profile
    const draftTree = ModelProviderProfileBar({
      profiles,
      activeProfileId: 'p1',
      editingProfileId: 'p2',
      selectedPresetId: 'openai',
      isNewDraft: true,
      busy: false,
      isEn: true,
      onSelectProfile,
      onNewProfile: vi.fn(),
      onDuplicateProfile: vi.fn(),
      onDeleteProfile: vi.fn(),
      onSelectPreset: vi.fn(),
    });
    const draftOpts = collectElements(draftTree, (el) => el.type === 'button' && el.props.role === 'option');
    expect(draftOpts.map((el) => el.props.tabIndex)).toEqual([0, -1]);

    // busy suppresses arrow navigation
    const busyTree = ModelProviderProfileBar({
      profiles,
      activeProfileId: 'p1',
      editingProfileId: 'p1',
      selectedPresetId: 'openai',
      isNewDraft: false,
      busy: true,
      isEn: true,
      onSelectProfile,
      onNewProfile: vi.fn(),
      onDuplicateProfile: vi.fn(),
      onDeleteProfile: vi.fn(),
      onSelectPreset: vi.fn(),
    });
    const busyListbox = findElement(busyTree, (el) => el.props.role === 'listbox')!;
    const busyEv = createRovingKeyEvent('ArrowDown', dom.container, dom.nodes[0]!);
    (busyListbox.props.onKeyDown as (ev: unknown) => void)(busyEv);
    expect(busyEv.preventDefault).not.toHaveBeenCalled();
  });
});

describe('SidebarAgentHubPanel selection status & PlatformAccountPanel aria-expanded', () => {
  it('starts selection from a session and announces the count until Done', () => {
    const h = createHarness('en');
    const localSession = makeLocalSession({ sessionId: 's1', title: 'Test chat' });
    const localActions = makeLocalActions();
    const product = {
      sessions: [localSession],
      activeSessionId: 's1',
      connectionMode: 'local',
      sessionsUnavailable: false,
      searchJumpEntryId: null,
      sessionSearchQuery: '',
      setSessionSearchQuery: vi.fn(),
      selectSession: vi.fn(),
      refreshBootstrap: vi.fn(async () => {}),
      ...localActions,
    } as unknown as OsmatProductStore;
    const hub = {
      configured: false,
      runners: [],
      onlineRunners: [],
      sessions: [],
      remoteSessions: [],
      allPendingApprovals: [],
      allPendingQuestions: [],
      activeTarget: null,
      activeSessionProviderId: null,
      activeSessionAgent: null,
      hasActiveRetry: false,
    } as unknown as AgentHubGlobalStore;

    const renderSidebar = () =>
      renderWithHarness(h, () =>
        SidebarAgentHubPanel({
          store: product,
          agentHub: hub,
        }),
      );

    let tree = renderSidebar();
    expect(findElement(tree, el => /ah-sb-(batch-toggle|new-group-btn)/.test(String(el.props.className)))).toBeNull();
    const list = findElement(tree, el => el.type === SidebarVirtualList)!;
    const row = (list.props.renderItem as (item: unknown) => AnyEl)((list.props.items as unknown[])[0]);
    (row.props.onStartBatch as (key: string) => void)('local:s1');
    tree = renderSidebar();
    expect(findElement(tree, el => el.props.role === 'status' && el.props.children === '1 selected')).not.toBeNull();
    const done = findElement(tree, el => el.props.className === 'ah-sb-batch-done')!;
    (done.props.onClick as () => void)();
    expect(findElement(renderSidebar(), el => el.props.className === 'ah-sb-batch-done')).toBeNull();
  });

  it('exposes aria-expanded and conditional aria-controls linked to password form in PlatformAccountPanel', () => {
    platformGatewayState.account = {
      user: {
        user_id: 'u1',
        email: 'user@example.com',
        display_name: 'Tanner',
        email_verified: true,
        role: 'owner',
        created_at: '2026-01-01T00:00:00Z',
      },
      workspaces: [],
    };
    const store = { pushToast: vi.fn() } as unknown as OsmatProductStore;
    const h = createHarness('en');

    let tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
    let pwBtn = findElement(
      tree,
      (el) => el.type === 'button' && typeof el.props['aria-expanded'] === 'boolean',
    );
    expect(pwBtn).not.toBeNull();
    expect(pwBtn?.props['aria-expanded']).toBe(false);
    expect(pwBtn?.props['aria-controls']).toBeUndefined();
    expect(findElement(tree, (el) => el.type === 'form')).toBeNull();

    (pwBtn!.props.onClick as () => void)();
    tree = renderWithHarness(h, () => PlatformAccountPanel({ store }));
    pwBtn = findElement(
      tree,
      (el) => el.type === 'button' && typeof el.props['aria-expanded'] === 'boolean',
    );
    const pwForm = findElement(tree, (el) => el.type === 'form');
    expect(pwBtn?.props['aria-expanded']).toBe(true);
    expect(typeof pwBtn?.props['aria-controls']).toBe('string');
    expect(pwForm?.props.id).toBe(pwBtn?.props['aria-controls']);
  });
});
