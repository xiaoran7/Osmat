/**
 * Behavioral unit tests for persisted model pinning and capability filters across web pickers.
 * Covers:
 * - `pinnedModelIds` sanitization, `togglePinnedModelId`, and settings backup preservation
 * - `modelCatalogFilters.ts` capability derivation, context formatting, and `*Unknown` suppression
 * - `ComposerModelList` capability chips, Pinned section, isolated pin toggle, and empty reset
 * - `MultiModelTargetPicker` pinned ordering, capability filtering, and roving `tabIndex`
 * - `buildModelPaletteEntries` pinned-first sorting and bilingual capability keyword search
 * Author: Tanner
 */
import type { ReactElement, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor } from '@osmat/protocol';

type HookKind = 'state' | 'ref' | 'memo' | 'effect' | 'layoutEffect';
type HookState = { kind: 'state'; value: unknown };
type EffectRec = { kind: 'effect' | 'layoutEffect'; deps?: unknown[]; create: () => void | (() => void); cleanup?: () => void };
type HookSlot = HookState | EffectRec | { kind: 'ref'; current: unknown } | { kind: 'memo'; deps?: unknown[]; value: unknown };
type HookHarness = {
  hooks: HookSlot[];
  cursor: number;
  expectedHookCount: number | null;
  pendingEffects: Array<() => void>;
};

let activeHarness: HookHarness | null = null;
const mockLocale = { current: 'en' as 'en' | 'zh' };

function createHookHarness(): HookHarness {
  return { hooks: [], cursor: 0, expectedHookCount: null, pendingEffects: [] };
}

function assertHookKind(slot: HookSlot | undefined, expected: HookKind, idx: number): void {
  if (slot && slot.kind !== expected) {
    throw new Error(`Hook order changed at index ${idx}: expected ${slot.kind}, got ${expected}`);
  }
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  h.cursor = 0;
  h.pendingEffects = [];
  activeHarness = h;
  try {
    const out = fn();
    if (h.expectedHookCount === null) {
      h.expectedHookCount = h.cursor;
    } else if (h.cursor !== h.expectedHookCount) {
      throw new Error(
        h.cursor > h.expectedHookCount
          ? `Rendered more hooks than during the previous render (${h.cursor} > ${h.expectedHookCount})`
          : `Rendered fewer hooks than expected (${h.cursor} < ${h.expectedHookCount})`,
      );
    }
    const effects = h.pendingEffects.splice(0);
    for (const run of effects) run();
    return out;
  } finally {
    activeHarness = null;
  }
}

function unmountHarness(h: HookHarness): void {
  for (const slot of h.hooks) {
    if (slot && typeof slot === 'object' && 'cleanup' in slot && typeof slot.cleanup === 'function') {
      slot.cleanup();
      slot.cleanup = undefined;
    }
  }
}

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react');
  const depsChanged = (prev?: unknown[], next?: unknown[]) => {
    if (!prev || !next || prev.length !== next.length) return true;
    return prev.some((v, i) => !Object.is(v, next[i]));
  };
  return {
    ...actual,
    memo: <T,>(comp: T) => comp,
    useId: () => ':r-model-pin:',
    useState: (initial: unknown) => {
      const h = activeHarness!;
      const idx = h.cursor++;
      assertHookKind(h.hooks[idx], 'state', idx);
      if (!h.hooks[idx]) {
        h.hooks[idx] = { kind: 'state', value: typeof initial === 'function' ? (initial as () => unknown)() : initial };
      }
      const slot = h.hooks[idx] as HookState;
      const setState = (next: unknown) => {
        slot.value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slot.value) : next;
      };
      return [slot.value, setState];
    },
    useRef: (initial: unknown) => {
      const h = activeHarness!;
      const idx = h.cursor++;
      assertHookKind(h.hooks[idx], 'ref', idx);
      if (!h.hooks[idx]) h.hooks[idx] = { kind: 'ref', current: initial };
      return h.hooks[idx];
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useMemo: <T,>(factory: () => T, deps?: unknown[]): T => {
      const h = activeHarness!;
      const idx = h.cursor++;
      assertHookKind(h.hooks[idx], 'memo', idx);
      const prev = h.hooks[idx] as { kind: 'memo'; deps?: unknown[]; value: T } | undefined;
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        h.hooks[idx] = { kind: 'memo', deps, value };
        return value;
      }
      return prev.value;
    },
    useEffect: (create: () => void | (() => void), deps?: unknown[]) => {
      const h = activeHarness!;
      const idx = h.cursor++;
      assertHookKind(h.hooks[idx], 'effect', idx);
      const prev = h.hooks[idx] as EffectRec | undefined;
      if (!prev || depsChanged(prev.deps, deps)) {
        const rec: EffectRec = { kind: 'effect', deps, create, cleanup: prev?.cleanup };
        h.hooks[idx] = rec;
        h.pendingEffects.push(() => {
          rec.cleanup?.();
          const c = rec.create();
          rec.cleanup = typeof c === 'function' ? c : undefined;
        });
      }
    },
    useLayoutEffect: (create: () => void | (() => void), deps?: unknown[]) => {
      const h = activeHarness!;
      const idx = h.cursor++;
      assertHookKind(h.hooks[idx], 'layoutEffect', idx);
      const prev = h.hooks[idx] as EffectRec | undefined;
      if (!prev || depsChanged(prev.deps, deps)) {
        const rec: EffectRec = { kind: 'layoutEffect', deps, create, cleanup: prev?.cleanup };
        h.hooks[idx] = rec;
        h.pendingEffects.push(() => {
          rec.cleanup?.();
          const c = rec.create();
          rec.cleanup = typeof c === 'function' ? c : undefined;
        });
      }
    },
  };
});

vi.mock('react-dom', async () => {
  const actual = await vi.importActual<typeof import('react-dom')>('react-dom');
  return {
    ...actual,
    createPortal: (node: ReactNode) => node,
  };
});

vi.mock('../src/i18n/messages', async () => {
  const actual = await vi.importActual<typeof import('../src/i18n/messages')>('../src/i18n/messages');
  return {
    ...actual,
    useI18n: () => ({
      locale: mockLocale.current,
      t: actual.getMessages(mockLocale.current),
    }),
  };
});

import { ComposerModelList } from '../src/components/ComposerModelPopover';
import {
  ModelCapabilityBadges,
  ModelCapabilityFilterChips,
  ModelFilterEmptyState,
  ModelPinButton,
} from '../src/components/ModelCatalogControls';
import { MultiModelTargetPicker } from '../src/components/MultiModelTargetPicker';
import { mergeRestoredUiPrefs } from '../src/components/settingsBackupUiPrefs';
import { filterPaletteEntries } from '../src/components/commandPaletteItems';
import { buildModelPaletteEntries } from '../src/lib/commandPaletteModelEntries';
import {
  filterAndPartitionModels,
  formatContextWindowLabel,
  getAvailableCapabilityTags,
  getModelCapabilityMeta,
} from '../src/lib/modelCatalogFilters';
import { DEFAULT_UI_PREFS, togglePinnedModelId } from '../src/state/uiPreferences';
import { sanitizeChatUiPrefs, sanitizePinnedModelIds } from '../src/state/uiPrefsSanitize';
import type { OsmatProductStore } from '../src/types/product';

type AnyEl = ReactElement<Record<string, unknown>>;

const STATELESS_EXPAND = new Set<unknown>([
  ModelCapabilityBadges,
  ModelCapabilityFilterChips,
  ModelFilterEmptyState,
  ModelPinButton,
]);

function expandNode(node: ReactNode): ReactNode {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
  const el = node as AnyEl;
  if (typeof el.type === 'function' && STATELESS_EXPAND.has(el.type)) {
    return expandNode((el.type as (props: Record<string, unknown>) => ReactNode)(el.props));
  }
  return el;
}

function collectElements(node: ReactNode, predicate: (el: AnyEl) => boolean, out: AnyEl[] = []): AnyEl[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return out;
  }
  const expanded = expandNode(node);
  if (!expanded || typeof expanded !== 'object') return out;
  if (Array.isArray(expanded)) {
    for (const child of expanded) collectElements(child, predicate, out);
    return out;
  }
  const el = expanded as AnyEl;
  if (predicate(el)) out.push(el);
  if (el.props?.children) collectElements(el.props.children as ReactNode, predicate, out);
  return out;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) return node.map(extractText).join('');
  const expanded = expandNode(node);
  if (typeof expanded === 'string' || typeof expanded === 'number') return String(expanded);
  if (!expanded || typeof expanded !== 'object') return '';
  if (Array.isArray(expanded)) return expanded.map(extractText).join('');
  return extractText((expanded as AnyEl).props?.children as ReactNode);
}

function makeModel(overrides: Partial<ModelDescriptor> & { id: string; displayName: string }): ModelDescriptor {
  return {
    provider: 'openai',
    tier: 'workhorse',
    tierScore: 80,
    tierReasons: [],
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    reasoning: false,
    supportedEfforts: [],
    modalities: { input: ['text'], output: ['text'] },
    preferredWireApi: 'openai-responses',
    ...overrides,
  };
}

const CATALOG: ModelDescriptor[] = [
  makeModel({
    id: 'openai/gpt-4.1',
    displayName: 'GPT-4.1',
    provider: 'openai',
    contextWindow: 1_000_000,
    reasoning: false,
    modalities: { input: ['text', 'image'], output: ['text'] },
  }),
  makeModel({
    id: 'anthropic/claude-sonnet-4',
    displayName: 'Claude Sonnet 4',
    provider: 'anthropic',
    contextWindow: 200_000,
    reasoning: true,
    supportedEfforts: ['medium', 'high'],
    modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
  }),
  makeModel({
    id: 'deepseek/deepseek-r1',
    displayName: 'DeepSeek R1',
    provider: 'deepseek',
    contextWindow: 128_000,
    reasoning: true,
    supportedEfforts: ['high'],
    modalities: { input: ['text'], output: ['text'] },
  }),
];

function makeStore(models: ModelDescriptor[] = CATALOG): OsmatProductStore {
  return {
    connectionMode: 'server-hub',
    models,
    selectedModelId: models[0]?.id ?? '',
    setSelectedModelId: vi.fn(),
    agents: [{ id: 'osmat', label: 'Osmat', available: true }],
    selectedAgentId: 'osmat',
    strengthProfile: 'auto',
    effortLevel: '',
    setStrengthProfile: vi.fn(),
    setSettingsOpen: vi.fn(),
    settings: {
      modelProfiles: [],
      activeModelProfileId: '',
    },
  } as unknown as OsmatProductStore;
}

describe('pinnedModelIds sanitization, toggle helper, and backup preservation', () => {
  it('sanitizes, trims, deduplicates, and falls back cleanly on invalid inputs', () => {
    expect(sanitizePinnedModelIds(['  a ', '', 42, 'a', 'b', '  '])).toEqual(['a', 'b']);
    expect(sanitizePinnedModelIds('not-an-array', ['fallback/1'])).toEqual(['fallback/1']);

    const chat = sanitizeChatUiPrefs(
      { pinnedModelIds: [' openai/gpt-4.1 ', null, 'openai/gpt-4.1', 'deepseek/deepseek-r1'] },
      DEFAULT_UI_PREFS.chat,
    );
    expect(chat.pinnedModelIds).toEqual(['openai/gpt-4.1', 'deepseek/deepseek-r1']);
  });

  it('toggles pinned model IDs without mutating or duplicating entries', () => {
    const added = togglePinnedModelId(['openai/gpt-4.1'], 'deepseek/deepseek-r1');
    expect(added).toEqual(['openai/gpt-4.1', 'deepseek/deepseek-r1']);
    const removed = togglePinnedModelId(added, 'openai/gpt-4.1');
    expect(removed).toEqual(['deepseek/deepseek-r1']);
    expect(togglePinnedModelId(removed, '   ')).toEqual(['deepseek/deepseek-r1']);
  });

  it('preserves pinnedModelIds during settings backup import/merge sanitization', () => {
    const imported = mergeRestoredUiPrefs(
      DEFAULT_UI_PREFS,
      { chat: { pinnedModelIds: ['anthropic/claude-sonnet-4', 'anthropic/claude-sonnet-4', ''] } },
      'merge',
    );
    expect(imported.chat.pinnedModelIds).toEqual(['anthropic/claude-sonnet-4']);

    const mergedFallback = mergeRestoredUiPrefs(
      { ...DEFAULT_UI_PREFS, chat: { ...DEFAULT_UI_PREFS.chat, pinnedModelIds: ['openai/gpt-4.1'] } },
      { chat: {} },
      'merge',
    );
    expect(mergedFallback.chat.pinnedModelIds).toEqual(['openai/gpt-4.1']);
  });
});

describe('modelCatalogFilters capability extraction and unknown-flag suppression', () => {
  it('formats context window labels and suppresses unknown or invalid values', () => {
    expect(formatContextWindowLabel(128_000)).toBe('128k');
    expect(formatContextWindowLabel(1_000_000)).toBe('1M');
    expect(formatContextWindowLabel(1_500_000)).toBe('1.5M');
    expect(formatContextWindowLabel(128_000, true)).toBeNull();
    expect(formatContextWindowLabel(0)).toBeNull();
  });

  it('suppresses reasoning, modality, and context tags when corresponding *Unknown flags are true', () => {
    const unknownModel = makeModel({
      id: 'unknown/model',
      displayName: 'Unknown Model',
      reasoning: true,
      reasoningUnknown: true,
      modalities: { input: ['text', 'image', 'pdf', 'audio'], output: ['text'] },
      modalitiesUnknown: true,
      contextWindow: 1_000_000,
      contextWindowUnknown: true,
    });
    expect(getModelCapabilityMeta(unknownModel)).toEqual({ tags: [], contextLabel: null });
    expect(getAvailableCapabilityTags([unknownModel])).toEqual([]);
  });

  it('hides capability chips with zero matches and partitions pinned models without rendering inactive pins', () => {
    // CATALOG has reasoning, vision, pdf, longContext — no audio
    expect(getAvailableCapabilityTags(CATALOG)).toEqual(['reasoning', 'vision', 'pdf', 'longContext']);

    const result = filterAndPartitionModels(CATALOG, {
      pinnedModelIds: ['inactive-profile/model-x', 'deepseek/deepseek-r1'],
    });
    expect(result.pinned.map((m) => m.id)).toEqual(['deepseek/deepseek-r1']);
    expect(result.remaining.map((m) => m.id)).toEqual(['openai/gpt-4.1', 'anthropic/claude-sonnet-4']);

    const filteredByChip = filterAndPartitionModels(CATALOG, {
      activeTags: ['reasoning', 'pdf'],
    });
    expect(filteredByChip.ordered.map((m) => m.id)).toEqual(['anthropic/claude-sonnet-4']);
  });
});

describe('ComposerModelList pinning, capability chips, and isolated pin toggle', () => {
  const harnesses: HookHarness[] = [];
  afterEach(() => {
    mockLocale.current = 'en';
    while (harnesses.length > 0) unmountHarness(harnesses.pop()!);
  });

  it('renders Pinned section first, hides zero-match chips, isolates pin toggle, and resets empty filters', () => {
    const h = createHookHarness();
    harnesses.push(h);
    const store = makeStore();
    const onClose = vi.fn();
    let pinnedModelIds = ['deepseek/deepseek-r1'];
    const onTogglePinModel = vi.fn((id: string) => {
      pinnedModelIds = togglePinnedModelId(pinnedModelIds, id);
    });

    const renderList = () =>
      renderWithHarness(h, () =>
        ComposerModelList({
          store,
          pinnedModelIds,
          onTogglePinModel,
          advOpen: false,
          onAdvOpenChange: vi.fn(),
          strengthItems: [{ value: 'auto', label: 'Auto', desc: 'Auto' }],
          onSelectAgent: vi.fn(),
          onClose,
        }),
      );

    let tree = renderList();
    // Chips should omit Audio (zero matches in CATALOG)
    const chips = collectElements(tree, (el) => el.type === 'button' && String(el.props.className ?? '').includes('model-cap-chip'));
    expect(chips.map((c) => extractText(c))).toEqual(['Reasoning', 'Vision', 'PDF', '200k+']);

    const getModelButtons = (node: ReactNode) => {
      const scrollEl = collectElements(node, (el) => el.props.className === 'composer-model-scroll')[0];
      return scrollEl
        ? collectElements(scrollEl, (el) => el.type === 'button' && el.props.className === 'composer-tier-option')
        : [];
    };

    // Pinned section places DeepSeek R1 first
    const modelButtons = getModelButtons(tree);
    expect(modelButtons.map((b) => extractText(b))).toEqual([
      'DeepSeek R1Reasoning128k',
      'GPT-4.1Vision1M',
      'Claude Sonnet 4ReasoningVisionPDF200k',
    ]);

    // Clicking pin toggle button calls onTogglePinModel with stopPropagation and does NOT select or close
    const pinButtons = collectElements(tree, (el) => el.type === 'button' && String(el.props.className ?? '').includes('model-pin-btn'));
    expect(pinButtons).toHaveLength(3);
    const stopPropagation = vi.fn();
    (pinButtons[1]!.props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onTogglePinModel).toHaveBeenCalledWith('openai/gpt-4.1');
    expect(store.setSelectedModelId).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Activate PDF chip + non-matching search query -> empty state with reset button
    const pdfChip = chips.find((c) => extractText(c) === 'PDF')!;
    (pdfChip.props.onClick as () => void)();
    tree = renderList();
    const filteredButtons = getModelButtons(tree);
    expect(filteredButtons).toHaveLength(1);
    expect(extractText(filteredButtons[0]!)).toContain('Claude Sonnet 4');

    const searchInput = collectElements(tree, (el) => el.type === 'input' && el.props.type === 'search')[0]!;
    (searchInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'deepseek' } });
    tree = renderList();
    expect(getModelButtons(tree)).toHaveLength(0);

    const resetBtn = collectElements(tree, (el) => el.type === 'button' && el.props.className === 'model-filter-reset-btn')[0];
    expect(resetBtn).toBeDefined();
    (resetBtn!.props.onClick as () => void)();
    tree = renderList();
    expect(getModelButtons(tree)).toHaveLength(3);
  });

  it('keeps ModelPinButton accessible name stable while toggling aria-pressed in EN and ZH', () => {
    const cases: Array<{ isEn: boolean; expectedName: string; unpinnedTitle: string; pinnedTitle: string }> = [
      {
        isEn: true,
        expectedName: 'Pin Synthetic One',
        unpinnedTitle: 'Pin Synthetic One',
        pinnedTitle: 'Unpin Synthetic One',
      },
      {
        isEn: false,
        expectedName: '置顶 Synthetic One',
        unpinnedTitle: '置顶 Synthetic One',
        pinnedTitle: '取消置顶 Synthetic One',
      },
    ];

    for (const c of cases) {
      const onTogglePin = vi.fn();
      const unpinnedBtn = ModelPinButton({
        modelId: 'synthetic/one',
        displayName: 'Synthetic One',
        pinned: false,
        isEn: c.isEn,
        onTogglePin,
      });
      expect(unpinnedBtn.props['aria-label']).toBe(c.expectedName);
      expect(unpinnedBtn.props['aria-pressed']).toBe(false);
      expect(unpinnedBtn.props.title).toBe(c.unpinnedTitle);

      const pinnedBtn = ModelPinButton({
        modelId: 'synthetic/one',
        displayName: 'Synthetic One',
        pinned: true,
        isEn: c.isEn,
        onTogglePin,
      });
      expect(pinnedBtn.props['aria-label']).toBe(c.expectedName);
      expect(pinnedBtn.props['aria-pressed']).toBe(true);
      expect(pinnedBtn.props.title).toBe(c.pinnedTitle);

      const unpinnedAgainBtn = ModelPinButton({
        modelId: 'synthetic/one',
        displayName: 'Synthetic One',
        pinned: false,
        isEn: c.isEn,
        onTogglePin,
      });
      expect(unpinnedAgainBtn.props['aria-label']).toBe(c.expectedName);
      expect(unpinnedAgainBtn.props['aria-pressed']).toBe(false);
      expect(unpinnedAgainBtn.props.title).toBe(c.unpinnedTitle);
    }
  });
});

describe('MultiModelTargetPicker pinned ordering, capability chips, and roving tabIndex', () => {
  const harnesses: HookHarness[] = [];
  afterEach(() => {
    while (harnesses.length > 0) unmountHarness(harnesses.pop()!);
    vi.unstubAllGlobals();
  });

  it('orders pinned models first while preserving roving tabIndex and isolated pin toggles', () => {
    vi.stubGlobal('window', {
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      visualViewport: { width: 1280, height: 800, offsetTop: 0, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    });
    vi.stubGlobal('document', {
      body: {},
      documentElement: { style: {} },
      activeElement: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const h = createHookHarness();
    harnesses.push(h);
    const onChangeSelected = vi.fn();
    const onTogglePinModel = vi.fn();
    const cardRef = {
      current: {
        getBoundingClientRect: () => ({ left: 20, top: 600, width: 500, right: 520, bottom: 680 }),
        closest: () => null,
      },
    } as unknown as React.RefObject<HTMLFormElement | null>;

    const renderPicker = () =>
      renderWithHarness(h, () =>
        MultiModelTargetPicker({
          models: CATALOG,
          selectedModelIds: ['anthropic/claude-sonnet-4'],
          onChangeSelected,
          pinnedModelIds: ['deepseek/deepseek-r1'],
          onTogglePinModel,
          open: true,
          onToggle: vi.fn(),
          onClose: vi.fn(),
          isEn: true,
          isMobile: false,
          composerCardRef: cardRef,
        }),
      );

    // First render measures bounds, second renders portaled dialog
    renderPicker();
    const tree = renderPicker();

    const options = collectElements(tree, (el) => el.type === 'button' && el.props.role === 'option');
    expect(options).toHaveLength(3);
    // DeepSeek R1 is pinned -> rendered first; Claude Sonnet 4 is selected -> gets tabIndex 0
    expect(extractText(options[0]!)).toContain('DeepSeek R1');
    expect(extractText(options[1]!)).toContain('GPT-4.1');
    expect(extractText(options[2]!)).toContain('Claude Sonnet 4');
    expect(options.map((o) => o.props.tabIndex)).toEqual([-1, -1, 0]);

    // Pin button click is isolated from compare selection
    const pinButtons = collectElements(tree, (el) => el.type === 'button' && String(el.props.className ?? '').includes('model-pin-btn'));
    expect(pinButtons).toHaveLength(3);
    const stopPropagation = vi.fn();
    (pinButtons[0]!.props.onClick as (e: { stopPropagation: () => void }) => void)({ stopPropagation });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(onTogglePinModel).toHaveBeenCalledWith('deepseek/deepseek-r1');
    expect(onChangeSelected).not.toHaveBeenCalled();
  });

  it('keeps hook count and order stable when the same mounted instance transitions across 0 -> 2 -> 1 models', () => {
    vi.stubGlobal('window', {
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      visualViewport: { width: 1280, height: 800, offsetTop: 0, addEventListener: vi.fn(), removeEventListener: vi.fn() },
    });
    vi.stubGlobal('document', {
      body: {},
      documentElement: { style: {} },
      activeElement: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    const h = createHookHarness();
    harnesses.push(h);
    const cardRef = {
      current: {
        getBoundingClientRect: () => ({ left: 20, top: 600, width: 500, right: 520, bottom: 680 }),
        closest: () => null,
      },
    } as unknown as React.RefObject<HTMLFormElement | null>;

    const renderWithModels = (models: ModelDescriptor[], open = false) =>
      renderWithHarness(h, () =>
        MultiModelTargetPicker({
          models,
          selectedModelIds: [],
          onChangeSelected: vi.fn(),
          pinnedModelIds: ['anthropic/claude-sonnet-4'],
          onTogglePinModel: vi.fn(),
          open,
          onToggle: vi.fn(),
          onClose: vi.fn(),
          isEn: true,
          isMobile: false,
          composerCardRef: cardRef,
        }),
      );

    // 0 models: early-returns null
    expect(renderWithModels([], false)).toBeNull();
    const initialHookCount = h.expectedHookCount;
    expect(initialHookCount).toBeGreaterThan(0);

    // 0 -> 2 models on the same mounted instance: renders trigger & popover without hook mismatch
    expect(renderWithModels(CATALOG.slice(0, 2), true)).not.toBeNull();
    const openTree = renderWithModels(CATALOG.slice(0, 2), true);
    const options = collectElements(openTree, (el) => el.type === 'button' && el.props.role === 'option');
    expect(options).toHaveLength(2);
    expect(extractText(options[0]!)).toContain('Claude Sonnet 4');
    expect(h.cursor).toBe(initialHookCount);

    // 2 -> 1 model on the same mounted instance: returns null without hook mismatch
    expect(renderWithModels(CATALOG.slice(0, 1), false)).toBeNull();
    expect(h.cursor).toBe(initialHookCount);
  });
});

describe('buildModelPaletteEntries pinned sorting and bilingual capability search', () => {
  it('sorts pinned models first and matches English/Chinese capability and pinned keywords', () => {
    const entries = buildModelPaletteEntries({
      isPlatformGateway: false,
      models: CATALOG,
      selectedModelId: 'openai/gpt-4.1',
      pinnedModelIds: ['inactive/model', 'deepseek/deepseek-r1'],
      labels: {
        modelEntryLabel: (name) => `Switch model: ${name}`,
        profileEntryLabel: (name) => `Switch provider: ${name}`,
        currentBadge: 'Current',
        profileBadge: 'Provider',
        pinnedBadge: 'Pinned',
      },
      onSelectModel: vi.fn(),
      onSelectProfile: vi.fn(),
    });

    // Pinned DeepSeek R1 sorts ahead of unpinned models
    expect(entries.map((e) => e.id)).toEqual([
      'model-deepseek/deepseek-r1',
      'model-openai/gpt-4.1',
      'model-anthropic/claude-sonnet-4',
    ]);
    expect(entries[0]!.badge).toBe('Pinned');
    expect(entries[1]!.badge).toBe('Current');

    // Bilingual capability search
    expect(filterPaletteEntries(entries, '推理').map((e) => e.id)).toEqual([
      'model-deepseek/deepseek-r1',
      'model-anthropic/claude-sonnet-4',
    ]);
    expect(filterPaletteEntries(entries, 'pdf').map((e) => e.id)).toEqual([
      'model-anthropic/claude-sonnet-4',
    ]);
    expect(filterPaletteEntries(entries, '1M').map((e) => e.id)).toEqual([
      'model-openai/gpt-4.1',
    ]);
    expect(filterPaletteEntries(entries, '置顶').map((e) => e.id)).toEqual([
      'model-deepseek/deepseek-r1',
    ]);
  });
});
