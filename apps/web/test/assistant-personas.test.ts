/**
 * Web client sync & UI state tests for Assistant Personas
 * (`productSseClient`, `productAndroidBridge`, `productSessionTree`, `ComposerPersonaPicker`).
 * Author: Tanner
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssistantPersona } from '@osmat/protocol';
import { FakeNode, installFakeDocument, makeKeyEvent } from './a11y-sidebar-test-helpers';

interface EffectSlot {
  fn: () => void | (() => void);
  deps?: unknown[];
  cleanup?: () => void;
}

interface HookHarness {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<EffectSlot | undefined>;
  pendingEffects: number[];
}

let activeHarness: HookHarness | null = null;

function createHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function flushEffects(h: HookHarness): void {
  const queue = h.pendingEffects.splice(0, h.pendingEffects.length);
  for (const idx of queue) {
    const slot = h.effects[idx];
    if (!slot) continue;
    if (slot.cleanup) {
      slot.cleanup();
      slot.cleanup = undefined;
    }
    const ret = slot.fn();
    if (typeof ret === 'function') slot.cleanup = ret;
  }
}

function unmountHarness(h: HookHarness): void {
  h.pendingEffects.length = 0;
  for (const slot of h.effects) {
    if (slot?.cleanup) {
      slot.cleanup();
      slot.cleanup = undefined;
    }
  }
}

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((v, i) => !Object.is(v, prev[i]));
}

function runWithHarness<T>(h: HookHarness, render: () => T): T {
  const prev = activeHarness;
  activeHarness = h;
  h.cursor = 0;
  try {
    return render();
  } finally {
    activeHarness = prev;
  }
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
        const prev = h.states[idx] as T;
        h.states[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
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
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps ?? []);
      const idx = h.cursor++;
      const prev = h.memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.memos[idx] = { value, deps };
        return value;
      }
      return prev.value as T;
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
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(fn, deps);
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || deps === undefined || depsChanged(prev.deps, deps)) {
        h.effects[idx] = { fn, deps, cleanup: prev?.cleanup };
        h.pendingEffects.push(idx);
      }
    },
    useId() {
      return activeHarness ? 'test-id' : actual.useId();
    },
    useContext<T>(ctx: { _currentValue?: T }) {
      if (!activeHarness) return actual.useContext(ctx as never);
      return ctx._currentValue as T;
    },
    useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(fn, deps);
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || deps === undefined || depsChanged(prev.deps, deps)) {
        h.effects[idx] = { fn, deps, cleanup: prev?.cleanup };
        h.pendingEffects.push(idx);
      }
    },
  };
});

vi.mock('../src/state/productApiClient', async () => {
  const actual = await vi.importActual<typeof import('../src/state/productApiClient')>('../src/state/productApiClient');
  return { ...actual, updateProductSession: vi.fn(async () => null) };
});

import { DEFAULT_PRODUCT_SETTINGS, normalizeProductSettings } from '../src/state/productSseClient';
import { buildAndroidConfigUpdatePayload, mapAndroidRecordToSession } from '../src/state/productAndroidBridge';
import { applyLocalSessionPatch } from '../src/state/productSessionTree';
import { updateProductSession } from '../src/state/productApiClient';
import {
  consumePendingPromptsHubTab,
  consumePendingRulesHubTab,
  requestRulesHubTab,
  subscribeRulesHubTabRequest,
} from '../src/state/productRulesApi';
import {
  ComposerPersonaToolbarControl,
  useComposerPersonaControl,
  WelcomePersonaSelector,
} from '../src/components/ComposerPersonaPicker';
import { PromptSkillsMemoryPage } from '../src/components/PromptSkillsMemoryPage';
import { IconCheck } from '../src/components/Icons';
import { consumeTopOverlayBack, ZeroShiftTabs } from '../src/components/Primitives';
import type { OsmatProductStore } from '../src/types/product';

type AnyElement = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, predicate: (el: AnyElement) => boolean, out: AnyElement[] = []): AnyElement[] {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  if (isValidElement(node)) {
    const el = node as AnyElement;
    if (predicate(el)) out.push(el);
    collectElements(el.props.children as ReactNode, predicate, out);
  }
  return out;
}

function textContent(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (isValidElement(node)) return textContent((node as AnyElement).props.children as ReactNode);
  return '';
}

const SAMPLE_PERSONAS: AssistantPersona[] = [
  {
    id: 'p_reviewer',
    name: 'Code Reviewer',
    description: 'Finds bugs first',
    systemInstruction: 'Review diffs carefully.',
    order: 0,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
  },
];

function makeStore(overrides: {
  personas?: AssistantPersona[];
  selectedAssistantId?: string;
  activeSession?: Partial<NonNullable<OsmatProductStore['activeSession']>> | null;
}): OsmatProductStore {
  return {
    settings: {
      ...DEFAULT_PRODUCT_SETTINGS,
      assistantPersonas: overrides.personas ?? SAMPLE_PERSONAS,
    },
    selectedAssistantId: overrides.selectedAssistantId ?? '',
    setSelectedAssistantId: vi.fn(),
    activeSession: overrides.activeSession === undefined
      ? null
      : overrides.activeSession === null
        ? null
        : {
            sessionId: 'sess_persona_ui',
            title: 'Test Session',
            workspaceLabel: '.osmat-workspace',
            agentId: 'osmat',
            strengthProfile: 'auto',
            modelId: 'gpt-4o',
            harnessMode: 'auto',
            executionPlane: 'server-hub',
            createdAt: '2026-12-28T00:00:00.000Z',
            updatedAt: '2026-12-28T00:00:00.000Z',
            entries: [],
            todos: [],
            ...overrides.activeSession,
          },
    applySessionPatch: vi.fn(),
    pushToast: vi.fn(),
    setActivePage: vi.fn(),
    refreshCompiledPrompt: vi.fn().mockResolvedValue(undefined),
    connectionMode: 'server-hub',
    permissionPolicy: 'auto',
    hostCapabilities: { platform: 'web' },
    models: [],
    skills: [],
  } as unknown as OsmatProductStore;
}

function renderOpenPicker(store: OsmatProductStore, isEn = true) {
  const hookHarness = createHarness();
  const controlHarness = createHarness();
  let config = runWithHarness(hookHarness, () => useComposerPersonaControl({ store, isEn }));
  expect(config).toBeDefined();
  config!.onToggle();
  config = runWithHarness(hookHarness, () => useComposerPersonaControl({ store, isEn }));
  const tree = runWithHarness(controlHarness, () => ComposerPersonaToolbarControl({ config: config! }));
  const trigger = collectElements(tree, (el) => el.type === 'button' && String(el.props.className ?? '').includes('composer-tool-btn'))[0]!;
  const options = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'option');
  const getOption = (key: string) => options.find((el) => el.props['data-persona-option'] === key);
  const hasCheck = (el: AnyElement) => collectElements(el, (child) => child.type === IconCheck).length > 0;
  return { config: config!, trigger, options, getOption, hasCheck, hookHarness };
}

describe('Web assistantPersonas settings & Android bridge sync', () => {
  it('normalizes assistantPersonas in product settings and mirrors them in Android config payload', () => {
    expect(DEFAULT_PRODUCT_SETTINGS.assistantPersonas).toEqual([]);

    const normalized = normalizeProductSettings({
      assistantPersonas: [
        {
          id: 'p_1',
          name: 'Architect',
          description: 'Designs clean systems',
          systemInstruction: 'Think in interfaces first.',
          modelId: 'gpt-4o',
          effort: 'high',
          generationParams: { temperature: 0.3 },
          order: 0,
          updatedAt: '2026-12-28T00:00:00.000Z',
        },
      ],
    });
    expect(normalized.assistantPersonas).toHaveLength(1);
    expect(normalized.assistantPersonas![0]!.name).toBe('Architect');

    const payload = buildAndroidConfigUpdatePayload({ assistantPersonas: normalized.assistantPersonas }, normalized);
    expect(payload.assistantPersonas).toHaveLength(1);
    expect((payload.assistantPersonas as Array<{ id: string }>)[0]!.id).toBe('p_1');
  });

  it('preserves assistantId and assistantInstruction in Android overlay mapping and local session patches', () => {
    const mapped = mapAndroidRecordToSession(
      { id: 'sess_1', title: 'Test', createdAt: 1000, updatedAt: 2000, messages: [] },
      { sess_1: { assistantId: 'p_1', assistantInstruction: 'Think in interfaces first.' } },
    );
    expect(mapped.assistantId).toBe('p_1');
    expect(mapped.assistantInstruction).toBe('Think in interfaces first.');

    const patched = applyLocalSessionPatch(mapped, { assistantId: 'p_2', assistantInstruction: 'New instruction' });
    expect(patched.assistantId).toBe('p_2');
    expect(patched.assistantInstruction).toBe('New instruction');
  });
});

describe('ComposerPersonaPicker selection & custom snapshot UI states', () => {
  it('marks Default as selected only when neither a saved persona nor a custom snapshot is active', () => {
    const store = makeStore({ activeSession: {} });
    const { trigger, options, getOption, hasCheck } = renderOpenPicker(store, true);

    expect(textContent(trigger)).toContain('Persona');
    expect(options).toHaveLength(2);
    const defaultOpt = getOption('default')!;
    const reviewerOpt = getOption('p_reviewer')!;
    expect(getOption('custom')).toBeUndefined();
    expect(defaultOpt.props['aria-selected']).toBe(true);
    expect(String(defaultOpt.props.className)).toContain('is-active');
    expect(hasCheck(defaultOpt)).toBe(true);
    expect(reviewerOpt.props['aria-selected']).toBe(false);
    expect(hasCheck(reviewerOpt)).toBe(false);
  });

  it('shows Custom as the sole selected option when a session has a custom snapshot without assistantId', () => {
    const store = makeStore({
      activeSession: {
        assistantId: undefined,
        assistantInstruction: 'Answer in concise bullet points.',
      },
    });
    const { config, trigger, options, getOption, hasCheck, hookHarness } = renderOpenPicker(store, true);

    expect(textContent(trigger)).toContain('Custom');
    expect(String(trigger.props.className)).toContain('active');
    expect(options).toHaveLength(3);

    const defaultOpt = getOption('default')!;
    const customOpt = getOption('custom')!;
    const reviewerOpt = getOption('p_reviewer')!;

    expect(defaultOpt.props['aria-selected']).toBe(false);
    expect(String(defaultOpt.props.className)).not.toContain('is-active');
    expect(hasCheck(defaultOpt)).toBe(false);

    expect(customOpt.props['aria-selected']).toBe(true);
    expect(String(customOpt.props.className)).toContain('is-active');
    expect(hasCheck(customOpt)).toBe(true);
    expect(textContent(customOpt)).toContain('Custom');
    expect(textContent(customOpt)).toContain('Answer in concise bullet points.');

    expect(reviewerOpt.props['aria-selected']).toBe(false);
    expect(hasCheck(reviewerOpt)).toBe(false);

    // Clicking Custom closes the popover without clearing the snapshot.
    (customOpt.props.onClick as () => void)();
    const afterCustomClick = runWithHarness(hookHarness, () => useComposerPersonaControl({ store, isEn: true }));
    expect(afterCustomClick?.open).toBe(false);
    expect(store.applySessionPatch).not.toHaveBeenCalled();
    expect(config.hasCustomSnapshot).toBe(true);
  });

  it('shows Custom as selected when a session references a deleted persona ID with a preserved snapshot', () => {
    const store = makeStore({
      personas: SAMPLE_PERSONAS,
      activeSession: {
        assistantId: 'p_deleted_legacy',
        assistantInstruction: 'Legacy deleted persona instructions.',
      },
    });
    const { trigger, options, getOption, hasCheck } = renderOpenPicker(store, false);

    expect(textContent(trigger)).toContain('自定义角色');
    expect(String(trigger.props.className)).toContain('active');
    expect(options).toHaveLength(3);

    const defaultOpt = getOption('default')!;
    const customOpt = getOption('custom')!;
    const reviewerOpt = getOption('p_reviewer')!;

    expect(defaultOpt.props['aria-selected']).toBe(false);
    expect(hasCheck(defaultOpt)).toBe(false);

    expect(customOpt.props['aria-selected']).toBe(true);
    expect(String(customOpt.props.className)).toContain('is-active');
    expect(hasCheck(customOpt)).toBe(true);
    expect(textContent(customOpt)).toContain('自定义角色');
    expect(textContent(customOpt)).toContain('Legacy deleted persona instructions.');

    expect(reviewerOpt.props['aria-selected']).toBe(false);
    expect(hasCheck(reviewerOpt)).toBe(false);
  });

  it('falls back to Default selected when a session references a deleted persona ID with no snapshot', () => {
    const store = makeStore({
      personas: SAMPLE_PERSONAS,
      activeSession: {
        assistantId: 'p_deleted_without_snapshot',
        assistantInstruction: undefined,
      },
    });
    const { config, trigger, options, getOption, hasCheck } = renderOpenPicker(store, true);

    expect(config.activePersonaName).toBeNull();
    expect(config.hasCustomSnapshot).toBe(false);
    expect(textContent(trigger)).toContain('Persona');
    expect(options).toHaveLength(2);
    expect(getOption('custom')).toBeUndefined();

    const defaultOpt = getOption('default')!;
    const reviewerOpt = getOption('p_reviewer')!;
    expect(defaultOpt.props['aria-selected']).toBe(true);
    expect(hasCheck(defaultOpt)).toBe(true);
    expect(reviewerOpt.props['aria-selected']).toBe(false);
  });

  it('marks only the matched saved persona as selected when assistantId matches a saved persona', () => {
    const store = makeStore({
      personas: SAMPLE_PERSONAS,
      activeSession: {
        assistantId: 'p_reviewer',
        assistantInstruction: 'Review diffs carefully.',
      },
    });
    const { config, trigger, options, getOption, hasCheck } = renderOpenPicker(store, true);

    expect(config.activePersonaName).toBe('Code Reviewer');
    expect(config.hasCustomSnapshot).toBe(false);
    expect(textContent(trigger)).toContain('Code Reviewer');
    expect(options).toHaveLength(2);
    expect(getOption('custom')).toBeUndefined();

    const defaultOpt = getOption('default')!;
    const reviewerOpt = getOption('p_reviewer')!;
    expect(defaultOpt.props['aria-selected']).toBe(false);
    expect(hasCheck(defaultOpt)).toBe(false);
    expect(reviewerOpt.props['aria-selected']).toBe(true);
    expect(String(reviewerOpt.props.className)).toContain('is-active');
    expect(hasCheck(reviewerOpt)).toBe(true);
  });

  it('keeps WelcomePersonaSelector Default chip selected when selectedAssistantId points to a deleted persona', () => {
    const store = makeStore({ selectedAssistantId: 'p_deleted' });
    const tree = WelcomePersonaSelector({ store, isEn: true });
    const buttons = collectElements(tree, (el) => el.type === 'button');
    expect(buttons).toHaveLength(2);
    expect(textContent(buttons[0]!)).toBe('Default');
    expect(buttons[0]!.props['aria-pressed']).toBe(true);
    expect(buttons[1]!.props['aria-pressed']).toBe(false);
  });
});

describe('ComposerPersonaToolbarControl keyboard focus restoration', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mountInteractivePicker(store: OsmatProductStore) {
    const doc = installFakeDocument();
    vi.stubGlobal('Element', FakeNode);

    const wrapNode = new FakeNode('div', { class: 'composer-prompt-wrap' });
    const triggerNode = new FakeNode('button', { class: 'composer-tool-btn' });
    const popoverNode = new FakeNode('div', { class: 'composer-prompt-popover', 'data-composer-popover': 'persona-picker' });
    const manageBtnNode = new FakeNode('button', { class: 'composer-prompt-scope-btn' });
    const closeBtnNode = new FakeNode('button', { class: 'composer-prompt-icon-btn' });
    const defaultOptNode = new FakeNode('button', { role: 'option', 'data-persona-option': 'default' });
    const customOptNode = new FakeNode('button', { role: 'option', 'data-persona-option': 'custom' });
    const reviewerOptNode = new FakeNode('button', { role: 'option', 'data-persona-option': 'p_reviewer' });

    popoverNode.append(manageBtnNode, closeBtnNode, defaultOptNode, customOptNode, reviewerOptNode);
    wrapNode.append(triggerNode);
    doc.body.append(wrapNode);

    const hookHarness = createHarness();
    const controlHarness = createHarness();

    const bindRef = (el: AnyElement | undefined, node: FakeNode | null) => {
      const ref = el?.props.ref as { current: unknown } | ((v: unknown) => void) | undefined;
      if (typeof ref === 'function') ref(node);
      else if (ref && typeof ref === 'object') ref.current = node;
    };

    const renderAndFlush = () => {
      const config = runWithHarness(hookHarness, () => useComposerPersonaControl({ store, isEn: true }));
      flushEffects(hookHarness);
      expect(config).toBeDefined();
      const tree = runWithHarness(controlHarness, () => ComposerPersonaToolbarControl({ config: config! }));
      const wrapEl = tree as AnyElement;
      const triggerEl = collectElements(tree, (el) => el.type === 'button' && String(el.props.className ?? '').includes('composer-tool-btn'))[0];
      const popoverEl = collectElements(tree, (el) => el.type === 'div' && el.props['data-composer-popover'] === 'persona-picker')[0];

      bindRef(wrapEl, wrapNode);
      bindRef(triggerEl, triggerNode);
      if (popoverEl) {
        if (!wrapNode.children.includes(popoverNode)) wrapNode.append(popoverNode);
        bindRef(popoverEl, popoverNode);
      } else {
        // Run cleanup before detaching popover (mirrors React commit order) and simulate browser focus fallback to body if still inside.
        flushEffects(controlHarness);
        const idx = wrapNode.children.indexOf(popoverNode);
        if (idx >= 0) wrapNode.children.splice(idx, 1);
        if (popoverNode.contains(doc.activeElement)) {
          doc.activeElement = doc.body;
        }
        return { config: config!, triggerEl: triggerEl!, popoverEl: null, options: [] as AnyElement[], closeBtnEl: undefined, manageBtnEl: undefined };
      }

      flushEffects(controlHarness);
      const options = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'option');
      const closeBtnEl = collectElements(tree, (el) => el.type === 'button' && el.props['aria-label'] === 'Close persona picker')[0];
      const manageBtnEl = collectElements(tree, (el) => el.type === 'button' && String(el.props.className ?? '').includes('composer-prompt-scope-btn'))[0];
      return { config: config!, triggerEl: triggerEl!, popoverEl, options, closeBtnEl, manageBtnEl };
    };

    return {
      doc,
      triggerNode,
      popoverNode,
      manageBtnNode,
      closeBtnNode,
      defaultOptNode,
      customOptNode,
      reviewerOptNode,
      renderAndFlush,
      unmount: () => {
        unmountHarness(controlHarness);
        unmountHarness(hookHarness);
      },
    };
  }

  it('restores activeElement to trigger on Escape, option selection, close button, and overlay back', () => {
    const store = makeStore({
      activeSession: {
        assistantId: undefined,
        assistantInstruction: 'Legacy custom instructions',
      },
    });
    const m = mountInteractivePicker(store);

    // 1. Open via keyboard on trigger -> focus option -> Escape restores focus to trigger
    let view = m.renderAndFlush();
    m.triggerNode.focus();
    (view.triggerEl.props.onClick as () => void)();
    view = m.renderAndFlush();
    expect(view.popoverEl).not.toBeNull();

    m.reviewerOptNode.focus();
    expect(m.doc.activeElement).toBe(m.reviewerOptNode);
    const esc = makeKeyEvent('Escape');
    m.doc.dispatchEvent('keydown', esc);
    expect(esc.preventDefault).toHaveBeenCalled();
    expect(esc.stopPropagation).toHaveBeenCalled();
    view = m.renderAndFlush();
    expect(view.popoverEl).toBeNull();
    expect(m.doc.activeElement).toBe(m.triggerNode);

    // 2. Re-open -> focus persona option -> Enter/click selects & restores focus to trigger
    (view.triggerEl.props.onClick as () => void)();
    view = m.renderAndFlush();
    m.reviewerOptNode.focus();
    const reviewerEl = view.options.find((o) => o.props['data-persona-option'] === 'p_reviewer')!;
    (reviewerEl.props.onClick as () => void)();
    view = m.renderAndFlush();
    expect(view.popoverEl).toBeNull();
    expect(m.doc.activeElement).toBe(m.triggerNode);

    // 3. Re-open -> focus custom snapshot option -> click closes & restores focus to trigger
    (view.triggerEl.props.onClick as () => void)();
    view = m.renderAndFlush();
    m.customOptNode.focus();
    const customEl = view.options.find((o) => o.props['data-persona-option'] === 'custom')!;
    (customEl.props.onClick as () => void)();
    view = m.renderAndFlush();
    expect(view.popoverEl).toBeNull();
    expect(m.doc.activeElement).toBe(m.triggerNode);

    // 4. Re-open -> focus close button -> click closes & restores focus to trigger
    (view.triggerEl.props.onClick as () => void)();
    view = m.renderAndFlush();
    m.closeBtnNode.focus();
    (view.closeBtnEl!.props.onClick as () => void)();
    view = m.renderAndFlush();
    expect(view.popoverEl).toBeNull();
    expect(m.doc.activeElement).toBe(m.triggerNode);

    // 5. Re-open -> focus default option -> overlay back closes & restores focus to trigger
    (view.triggerEl.props.onClick as () => void)();
    view = m.renderAndFlush();
    m.defaultOptNode.focus();
    expect(consumeTopOverlayBack()).toBe(true);
    view = m.renderAndFlush();
    expect(view.popoverEl).toBeNull();
    expect(m.doc.activeElement).toBe(m.triggerNode);

    m.unmount();
  });

  it('does not steal focus on outside pointerdown or Manage navigation', () => {
    const store = makeStore({ activeSession: {} });
    const m = mountInteractivePicker(store);

    // 1. Open -> focus inside popover -> outside pointerdown must NOT steal focus to trigger
    let view = m.renderAndFlush();
    (view.triggerEl.props.onClick as () => void)();
    view = m.renderAndFlush();
    expect(view.popoverEl).not.toBeNull();

    m.reviewerOptNode.focus();
    const outsideInput = new FakeNode('textarea');
    m.doc.body.append(outsideInput);
    const focusCallsBefore = m.triggerNode.focusCalls;
    outsideInput.focus();
    m.doc.dispatchEvent('pointerdown', { target: outsideInput });
    view = m.renderAndFlush();
    expect(view.popoverEl).toBeNull();
    expect(m.doc.activeElement).toBe(outsideInput);
    expect(m.triggerNode.focusCalls).toBe(focusCallsBefore);

    // 2. Open -> focus inside popover -> pointerdown outside while activeElement is still inside popover
    (view.triggerEl.props.onClick as () => void)();
    view = m.renderAndFlush();
    m.reviewerOptNode.focus();
    const focusCallsBeforeEarly = m.triggerNode.focusCalls;
    m.doc.dispatchEvent('pointerdown', { target: outsideInput });
    view = m.renderAndFlush();
    expect(view.popoverEl).toBeNull();
    expect(m.triggerNode.focusCalls).toBe(focusCallsBeforeEarly);

    // 3. Open -> focus Manage button -> click Manage must NOT yank focus back to trigger
    (view.triggerEl.props.onClick as () => void)();
    view = m.renderAndFlush();
    m.manageBtnNode.focus();
    const focusCallsBeforeManage = m.triggerNode.focusCalls;
    (view.manageBtnEl!.props.onClick as () => void)();
    view = m.renderAndFlush();
    expect(view.popoverEl).toBeNull();
    expect(store.setActivePage).toHaveBeenCalledWith('prompts');
    expect(m.triggerNode.focusCalls).toBe(focusCallsBeforeManage);

    m.unmount();
  });
});

function makeManyPersonas(count: number): AssistantPersona[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `p_${idx + 1}`,
    name: `Persona ${idx + 1}`,
    description: `Role ${idx + 1}`,
    systemInstruction: `Instruction ${idx + 1}`,
    order: idx,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
  }));
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('ComposerPersonaPicker hub handoff, rollback, overflow, and empty state', () => {
  afterEach(() => {
    consumePendingPromptsHubTab();
    vi.mocked(updateProductSession).mockReset();
    vi.mocked(updateProductSession).mockResolvedValue(null);
  });

  it('hands off Manage to personas tab on initial mount and already-open sidebar, preserving rules handoff', () => {
    const store = makeStore({ activeSession: {} });
    const { config } = renderOpenPicker(store, true);
    const rulesListener = vi.fn();
    const unsubRules = subscribeRulesHubTabRequest(rulesListener);

    config.onOpenManage?.();
    expect(store.setActivePage).toHaveBeenCalledWith('prompts');
    expect(rulesListener).not.toHaveBeenCalled();
    expect(consumePendingRulesHubTab()).toBe(false);

    const hubHarness = createHarness();
    const renderHubTab = () => {
      const tree = runWithHarness(hubHarness, () => PromptSkillsMemoryPage({ store }));
      flushEffects(hubHarness);
      return collectElements(tree, (el) => el.type === ZeroShiftTabs)[0]!.props.activeTab as string;
    };
    expect(renderHubTab()).toBe('personas');

    requestRulesHubTab();
    expect(rulesListener).toHaveBeenCalledTimes(1);
    expect(renderHubTab()).toBe('rules');

    config.onOpenManage?.();
    expect(renderHubTab()).toBe('personas');

    unsubRules();
    unmountHarness(hubHarness);
  });

  it('rolls back optimistic persona patch and pushes bilingual toast on null return or rejection', async () => {
    const personas = makeManyPersonas(2);
    const storeEn = makeStore({
      personas,
      activeSession: { assistantId: 'p_1', assistantInstruction: 'Instruction 1' },
    });
    vi.mocked(updateProductSession).mockResolvedValueOnce(null);
    const cfgEn = runWithHarness(createHarness(), () => useComposerPersonaControl({ store: storeEn, isEn: true }));
    cfgEn!.onSelect('p_2');
    await flushMicrotasks();

    expect(storeEn.applySessionPatch).toHaveBeenNthCalledWith(1, 'sess_persona_ui', storeEn.activeSession, {
      assistantId: 'p_2',
      assistantInstruction: 'Instruction 2',
    });
    expect(storeEn.applySessionPatch).toHaveBeenNthCalledWith(2, 'sess_persona_ui', storeEn.activeSession, {
      assistantId: 'p_1',
      assistantInstruction: 'Instruction 1',
    });
    expect(storeEn.pushToast).toHaveBeenCalledWith('Failed to update session persona. Please retry.');

    const storeZh = makeStore({ personas, activeSession: {} });
    vi.mocked(updateProductSession).mockRejectedValueOnce(new Error('network down'));
    const cfgZh = runWithHarness(createHarness(), () => useComposerPersonaControl({ store: storeZh, isEn: false }));
    cfgZh!.onSelect('p_1');
    await flushMicrotasks();

    expect(storeZh.applySessionPatch).toHaveBeenNthCalledWith(2, 'sess_persona_ui', storeZh.activeSession, {
      assistantId: undefined,
      assistantInstruction: undefined,
    });
    expect(storeZh.pushToast).toHaveBeenCalledWith('切换会话角色失败，请重试');
  });

  it('ignores stale responses and errors when switching personas rapidly in the same session', async () => {
    const personas = makeManyPersonas(2);
    const store = makeStore({ personas, activeSession: {} });
    let resolveFirst!: (val: null) => void;
    let resolveSecond!: (val: NonNullable<OsmatProductStore['activeSession']>) => void;
    vi.mocked(updateProductSession)
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r as (v: null) => void; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r as (v: NonNullable<OsmatProductStore['activeSession']>) => void; }));

    const cfg = runWithHarness(createHarness(), () => useComposerPersonaControl({ store, isEn: true }));
    cfg!.onSelect('p_1');
    cfg!.onSelect('p_2');

    resolveFirst(null);
    await flushMicrotasks();
    expect(store.pushToast).not.toHaveBeenCalled();
    expect(store.applySessionPatch).toHaveBeenCalledTimes(2);

    const updated = { ...store.activeSession!, assistantId: 'p_2', assistantInstruction: 'Instruction 2' };
    resolveSecond(updated);
    await flushMicrotasks();
    expect(store.applySessionPatch).toHaveBeenNthCalledWith(3, 'sess_persona_ui', updated);
  });

  it('surfaces +N overflow chip in WelcomePersonaSelector, keeps active persona beyond index 8 visible, and stays null when empty', () => {
    expect(WelcomePersonaSelector({ store: makeStore({ personas: [] }), isEn: true })).toBeNull();

    const store = makeStore({ personas: makeManyPersonas(10), selectedAssistantId: 'p_10' });
    const buttons = collectElements(WelcomePersonaSelector({ store, isEn: true }), (el) => el.type === 'button');
    expect(buttons).toHaveLength(10);
    const activeChip = buttons.find((b) => textContent(b) === 'Persona 10');
    expect(activeChip?.props['aria-pressed']).toBe(true);

    const overflowChip = buttons.find((b) => b.props['data-welcome-persona-overflow'] === 2)!;
    expect(textContent(overflowChip)).toBe('+2');
    (overflowChip.props.onClick as () => void)();
    expect(consumePendingPromptsHubTab()).toBe('personas');
    expect(store.setActivePage).toHaveBeenCalledWith('prompts');
  });

  it('keeps toolbar control accessible when 0 personas exist and renders empty-state Manage button', () => {
    const store = makeStore({ personas: [], activeSession: {} });
    const hook = createHarness();
    let cfg = runWithHarness(hook, () => useComposerPersonaControl({ store, isEn: false }));
    expect(cfg).toBeDefined();
    cfg!.onToggle();
    cfg = runWithHarness(hook, () => useComposerPersonaControl({ store, isEn: false }));
    const tree = runWithHarness(createHarness(), () => ComposerPersonaToolbarControl({ config: cfg! }));

    const emptyBox = collectElements(tree, (el) => el.type === 'div' && el.props['data-persona-empty'] === 'true')[0]!;
    expect(textContent(emptyBox)).toContain('暂无已保存角色');
    const manageBtn = collectElements(tree, (el) => el.type === 'button' && el.props['data-persona-empty-manage'] === 'true')[0]!;
    (manageBtn.props.onClick as () => void)();
    expect(consumePendingPromptsHubTab()).toBe('personas');
    expect(store.setActivePage).toHaveBeenCalledWith('prompts');
  });
});
