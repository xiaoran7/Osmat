/**
 * Osmat Web — Behavioral Regression Tests for Compare Draft Clear, `@model:` Stripping,
 * Stale Target Pruning, and Expanded `/slash` Submission (`compare-draft-and-mentions.test.ts`).
 * Author: Tanner
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelDescriptor } from '@osmat/protocol';
import {
  parseModelMentionsFromPrompt,
  stripModelMentionsFromPrompt,
} from '../src/lib/composerMentionProviders';
import {
  MultiModelTargetPicker,
  resolveEffectiveCompareTargets,
  resolveLocalSubmissionTargets,
  submitLocalOrComparePrompt,
  updateCompareSelectionAndDraft,
} from '../src/components/MultiModelTargetPicker';
import { pruneCompareModelIds } from '../src/state/compareRunActions';
import type { OsmatProductStore } from '../src/types/product';
import { readSessionDraft, writeSessionDraft } from '../src/utils/experienceContinuity';

const CATALOG: ModelDescriptor[] = [
  { id: 'claude-sonnet-4', displayName: 'Claude-Sonnet', provider: 'anthropic' },
  { id: 'gpt-4o', displayName: 'GPT-4o', provider: 'openai' },
  { id: 'gemini-2.5-pro', displayName: 'Gemini-2.5', provider: 'google' },
];

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    key(index: number) {
      return [...data.keys()][index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    },
  };
}

describe('stripModelMentionsFromPrompt', () => {
  it('strips repeated mentions, display-name mentions, and case-insensitive @MODEL: tokens', () => {
    const draft = '@MODEL:GPT-4o compare @model:gpt-4o with @Model:Claude-Sonnet summarize diff';
    expect(stripModelMentionsFromPrompt(draft, CATALOG, 'gpt-4o')).toBe(
      'compare with @Model:Claude-Sonnet summarize diff',
    );
    expect(stripModelMentionsFromPrompt(draft, CATALOG)).toBe('compare with summarize diff');
  });

  it('handles surrounding punctuation, dotted model IDs, and multi-line prompts cleanly', () => {
    expect(
      stripModelMentionsFromPrompt(
        'Compare @model:gemini-2.5-pro, @model:gpt-4o. Explain!',
        CATALOG,
        'gemini-2.5-pro',
      ),
    ).toBe('Compare, @model:gpt-4o. Explain!');

    expect(
      stripModelMentionsFromPrompt(
        'Ask @model:gpt-4o.\nNext line @model:claude-sonnet-4!',
        CATALOG,
      ),
    ).toBe('Ask.\nNext line!');

    const parsed = parseModelMentionsFromPrompt(
      'Ask @Model:gemini-2.5-pro and @MODEL:gpt-4o: summarize',
      CATALOG,
    );
    expect(parsed.mentionedModelIds).toEqual(['gemini-2.5-pro', 'gpt-4o']);
    expect(parsed.cleanedPrompt).toBe('Ask and: summarize');
  });

  it('preserves unresolved mentions when catalog is non-empty and returns original text when unchanged', () => {
    const unchanged = '  Keep spacing @model:nonexistent  ';
    expect(stripModelMentionsFromPrompt(unchanged, CATALOG, 'gpt-4o')).toBe(unchanged);
    expect(stripModelMentionsFromPrompt(unchanged, CATALOG)).toBe(unchanged);
  });

  it('preserves unrelated Python indentation, tabs, Markdown structure, and internal spacing when stripping mentions', () => {
    // Reviewer repro: Python block preceded by @model: mention on same line or own line
    const pythonSameLine = "@model:gpt-4o if ready:\n    print('x')\n        return True";
    expect(stripModelMentionsFromPrompt(pythonSameLine, CATALOG, 'gpt-4o')).toBe(
      "if ready:\n    print('x')\n        return True",
    );

    const pythonOwnLine = "@model:claude-sonnet-4 @model:gpt-4o\nif ready:\n    print('x')";
    expect(stripModelMentionsFromPrompt(pythonOwnLine, CATALOG, 'claude-sonnet-4')).toBe(
      "@model:gpt-4o\nif ready:\n    print('x')",
    );
    expect(stripModelMentionsFromPrompt(pythonOwnLine, CATALOG)).toBe(
      "if ready:\n    print('x')",
    );

    // Tabs, Markdown nested lists, fenced code blocks, and intentional double spaces
    const markdownDraft = [
      '@model:gpt-4o Review:',
      '- item 1',
      '  - nested  item',
      '',
      '```py',
      'if ready:',
      "    print('a  b')",
      '\treturn 1',
      '```',
      '@model:claude-sonnet-4',
    ].join('\n');
    const expectedMarkdown = [
      'Review:',
      '- item 1',
      '  - nested  item',
      '',
      '```py',
      'if ready:',
      "    print('a  b')",
      '\treturn 1',
      '```',
    ].join('\n');
    expect(stripModelMentionsFromPrompt(markdownDraft, CATALOG)).toBe(expectedMarkdown);
    expect(parseModelMentionsFromPrompt(markdownDraft, CATALOG)).toEqual({
      mentionedModelIds: ['gpt-4o', 'claude-sonnet-4'],
      cleanedPrompt: expectedMarkdown,
    });

    // Indented line with inline mention keeps its leading indentation; autocomplete trailing space clears cleanly
    expect(stripModelMentionsFromPrompt("if ready:\n    @model:gpt-4o print('x')", CATALOG, 'gpt-4o')).toBe(
      "if ready:\n    print('x')",
    );
    expect(stripModelMentionsFromPrompt('@model:gpt-4o ', CATALOG, 'gpt-4o')).toBe('');
  });
});

describe('resolveEffectiveCompareTargets stale picker pruning', () => {
  it('prunes stale pickerModelIds absent from active catalog when models is non-empty', () => {
    const res = resolveEffectiveCompareTargets(
      ['deleted-model', 'claude-sonnet-4', 'removed-provider-model'],
      '@model:gpt-4o Compare architectures',
      CATALOG,
    );
    expect(res.modelIds).toEqual(['claude-sonnet-4', 'gpt-4o']);
    expect(res.mentionedModelIds).toEqual(['gpt-4o']);
    expect(res.cleanedPrompt).toBe('Compare architectures');
  });

  it('keeps picker fallback when model catalog is empty', () => {
    const res = resolveEffectiveCompareTargets(
      ['custom-a', 'custom-b'],
      'Summarize',
      [],
    );
    expect(res.modelIds).toEqual(['custom-a', 'custom-b']);
    expect(res.cleanedPrompt).toBe('Summarize');
  });
});

describe('submitLocalOrComparePrompt & resolveLocalSubmissionTargets draft clear order', () => {
  let storage: Storage;

  beforeEach(() => {
    storage = createMemoryStorage();
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('localStorage', storage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('clears composerText and local draft only upon acceptance for @model: compare sends', () => {
    const scopeKey = 'local:sess_compare';
    const submittedDraft = '@model:claude-sonnet-4 @model:gpt-4o summarize this diff';
    writeSessionDraft(scopeKey, submittedDraft);

    const setComposerText = vi.fn();
    let capturedOnAccepted: (() => void) | undefined;
    let capturedOverrideText: string | undefined;
    const sendComparePrompt = vi.fn((_ids: string[], opts?: { overrideText?: string; onAccepted?: () => void }) => {
      capturedOnAccepted = opts?.onAccepted;
      capturedOverrideText = opts?.overrideText;
      return Promise.resolve(true);
    });
    const store = {
      setComposerText,
      sendComparePrompt,
      sendPrompt: vi.fn(),
    } as unknown as OsmatProductStore;

    const draftScopeKeyRef = { current: scopeKey };
    const composerTextRef = { current: submittedDraft };
    const targets = resolveEffectiveCompareTargets([], submittedDraft, CATALOG);

    submitLocalOrComparePrompt({
      store,
      compareModelIds: targets.modelIds,
      cleanedPrompt: targets.cleanedPrompt,
      composerText: submittedDraft,
      submittedDraft,
      submittedScopeKey: scopeKey,
      draftScopeKeyRef,
      composerTextRef,
    });

    expect(sendComparePrompt).toHaveBeenCalledTimes(1);
    expect(capturedOverrideText).toBe('summarize this diff');
    // Must never clear before server acceptance
    expect(setComposerText).not.toHaveBeenCalled();
    expect(composerTextRef.current).toBe(submittedDraft);
    expect(readSessionDraft(scopeKey)).toBe(submittedDraft);

    // Server accepts the request -> clears live composer text, ref, and persisted draft
    capturedOnAccepted?.();
    expect(setComposerText).toHaveBeenCalledTimes(1);
    expect(setComposerText).toHaveBeenCalledWith('');
    expect(composerTextRef.current).toBe('');
    expect(readSessionDraft(scopeKey)).toBe('');
  });

  it('preserves newer user edits typed while compare request is in flight', () => {
    const scopeKey = 'local:sess_inflight';
    const submittedDraft = '@model:claude-sonnet-4 @model:gpt-4o first prompt';
    writeSessionDraft(scopeKey, submittedDraft);

    const setComposerText = vi.fn();
    let capturedOnAccepted: (() => void) | undefined;
    const store = {
      setComposerText,
      sendComparePrompt: vi.fn((_ids: string[], opts?: { onAccepted?: () => void }) => {
        capturedOnAccepted = opts?.onAccepted;
        return Promise.resolve(true);
      }),
      sendPrompt: vi.fn(),
    } as unknown as OsmatProductStore;

    const draftScopeKeyRef = { current: scopeKey };
    const composerTextRef = { current: submittedDraft };
    const targets = resolveEffectiveCompareTargets([], submittedDraft, CATALOG);

    submitLocalOrComparePrompt({
      store,
      compareModelIds: targets.modelIds,
      cleanedPrompt: targets.cleanedPrompt,
      composerText: submittedDraft,
      submittedDraft,
      submittedScopeKey: scopeKey,
      draftScopeKeyRef,
      composerTextRef,
    });

    // User types a new draft before server accepts
    composerTextRef.current = 'follow-up draft while in flight';
    writeSessionDraft(scopeKey, 'follow-up draft while in flight');

    capturedOnAccepted?.();
    expect(setComposerText).not.toHaveBeenCalled();
    expect(composerTextRef.current).toBe('follow-up draft while in flight');
    expect(readSessionDraft(scopeKey)).toBe('follow-up draft while in flight');
  });

  it('extracts and strips @model: mentions from expanded /slash prompts and clears draft on acceptance', () => {
    const scopeKey = 'local:sess_slash';
    const rawSlashDraft = '/review';
    writeSessionDraft(scopeKey, rawSlashDraft);

    const setComposerText = vi.fn();
    let compareAccepted: (() => void) | undefined;
    const sendComparePrompt = vi.fn((_ids: string[], opts?: { overrideText?: string; onAccepted?: () => void }) => {
      compareAccepted = opts?.onAccepted;
      return Promise.resolve(true);
    });
    let singleAccepted: (() => void) | undefined;
    const sendPrompt = vi.fn((_override?: string, _extra?: unknown, opts?: { onAccepted?: () => void }) => {
      singleAccepted = opts?.onAccepted;
      return Promise.resolve(true);
    });
    const store = { setComposerText, sendComparePrompt, sendPrompt } as unknown as OsmatProductStore;

    // Case 1: Expanded /slash prompt with 2 @model: tokens -> compare send with stripped body
    const compareTargets = resolveEffectiveCompareTargets(['stale-id'], rawSlashDraft, CATALOG);
    const expandedCompare = resolveLocalSubmissionTargets({
      alreadyExpanded: true,
      rawText: '@model:claude-sonnet-4 @model:gpt-4o Review src/app.ts',
      pickerModelIds: ['stale-id'],
      models: CATALOG,
      compareTargets,
    });
    expect(expandedCompare).toEqual({
      compareModelIds: ['claude-sonnet-4', 'gpt-4o'],
      cleanedPrompt: 'Review src/app.ts',
      expandedPrompt: 'Review src/app.ts',
    });

    const draftScopeKeyRef = { current: scopeKey };
    const composerTextRef = { current: rawSlashDraft };
    submitLocalOrComparePrompt({
      store,
      ...expandedCompare,
      composerText: rawSlashDraft,
      submittedDraft: rawSlashDraft,
      submittedScopeKey: scopeKey,
      draftScopeKeyRef,
      composerTextRef,
    });
    expect(sendComparePrompt).toHaveBeenCalledWith(
      ['claude-sonnet-4', 'gpt-4o'],
      expect.objectContaining({ overrideText: 'Review src/app.ts', alreadyExpanded: true }),
    );
    compareAccepted?.();
    expect(setComposerText).toHaveBeenCalledWith('');
    expect(readSessionDraft(scopeKey)).toBe('');

    // Case 2: Expanded /slash prompt with 1 @model: token -> single-model send without leaking @model: token
    setComposerText.mockClear();
    writeSessionDraft(scopeKey, rawSlashDraft);
    composerTextRef.current = rawSlashDraft;
    const expandedSingle = resolveLocalSubmissionTargets({
      alreadyExpanded: true,
      rawText: '@model:gpt-4o Review src/index.ts',
      pickerModelIds: [],
      models: CATALOG,
      compareTargets: resolveEffectiveCompareTargets([], rawSlashDraft, CATALOG),
    });
    expect(expandedSingle).toEqual({
      compareModelIds: ['gpt-4o'],
      cleanedPrompt: 'Review src/index.ts',
      expandedPrompt: 'Review src/index.ts',
    });

    submitLocalOrComparePrompt({
      store,
      ...expandedSingle,
      composerText: rawSlashDraft,
      submittedDraft: rawSlashDraft,
      submittedScopeKey: scopeKey,
      draftScopeKeyRef,
      composerTextRef,
    });
    expect(sendPrompt).toHaveBeenCalledWith('Review src/index.ts', undefined, expect.objectContaining({ alreadyExpanded: true }));
    singleAccepted?.();
    expect(setComposerText).toHaveBeenCalledWith('');
    expect(readSessionDraft(scopeKey)).toBe('');
  });
});

describe('updateCompareSelectionAndDraft (MultiModelSelectedBar onRemove / onClear)', () => {
  let storage: Storage;

  beforeEach(() => {
    storage = createMemoryStorage();
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('localStorage', storage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('removes matching inline @model: mentions and updates picker selection + draft persistence', () => {
    const scopeKey = 'local:sess_bar';
    const initialDraft = '@model:claude-sonnet-4 @MODEL:GPT-4o Explain the diff';
    writeSessionDraft(scopeKey, initialDraft);

    let pickerIds = ['claude-sonnet-4', 'gemini-2.5-pro'];
    const setCompareModelIds = vi.fn((next: string[]) => {
      pickerIds = next;
    });
    const setComposerText = vi.fn();
    const composerTextRef = { current: initialDraft };
    const store = {
      get compareModelIds() {
        return pickerIds;
      },
      setCompareModelIds,
      models: CATALOG,
      setComposerText,
    };

    // Remove inline-only model gpt-4o
    updateCompareSelectionAndDraft({
      store,
      composerTextRef,
      draftScopeKey: scopeKey,
      removeModelId: 'gpt-4o',
    });
    expect(pickerIds).toEqual(['claude-sonnet-4', 'gemini-2.5-pro']);
    expect(composerTextRef.current).toBe('@model:claude-sonnet-4 Explain the diff');
    expect(setComposerText).toHaveBeenCalledWith('@model:claude-sonnet-4 Explain the diff');
    expect(readSessionDraft(scopeKey)).toBe('@model:claude-sonnet-4 Explain the diff');

    // Remove picker-only model gemini-2.5-pro -> should not rewrite composerText
    setComposerText.mockClear();
    updateCompareSelectionAndDraft({
      store,
      composerTextRef,
      draftScopeKey: scopeKey,
      removeModelId: 'gemini-2.5-pro',
    });
    expect(pickerIds).toEqual(['claude-sonnet-4']);
    expect(setComposerText).not.toHaveBeenCalled();

    // Clear all -> empties picker and strips remaining inline @model: mentions
    updateCompareSelectionAndDraft({
      store,
      composerTextRef,
      draftScopeKey: scopeKey,
    });
    expect(pickerIds).toEqual([]);
    expect(composerTextRef.current).toBe('Explain the diff');
    expect(setComposerText).toHaveBeenCalledWith('Explain the diff');
    expect(readSessionDraft(scopeKey)).toBe('Explain the diff');

    const remainingTargets = resolveEffectiveCompareTargets(pickerIds, composerTextRef.current, CATALOG);
    expect(remainingTargets.modelIds).toEqual([]);
  });

  it('preserves multi-line code indentation in live text and persisted draft when removing or clearing compare models', () => {
    const scopeKey = 'local:sess_py_indent';
    const initialDraft = "@model:claude-sonnet-4 @model:gpt-4o\nif ready:\n    print('x')";
    writeSessionDraft(scopeKey, initialDraft);

    let pickerIds = ['claude-sonnet-4', 'gpt-4o'];
    const setComposerText = vi.fn();
    const composerTextRef = { current: initialDraft };
    const store = {
      get compareModelIds() {
        return pickerIds;
      },
      setCompareModelIds: (next: string[]) => {
        pickerIds = next;
      },
      models: CATALOG,
      setComposerText,
    };

    updateCompareSelectionAndDraft({
      store,
      composerTextRef,
      draftScopeKey: scopeKey,
      removeModelId: 'claude-sonnet-4',
    });
    expect(composerTextRef.current).toBe("@model:gpt-4o\nif ready:\n    print('x')");
    expect(setComposerText).toHaveBeenCalledWith("@model:gpt-4o\nif ready:\n    print('x')");
    expect(readSessionDraft(scopeKey)).toBe("@model:gpt-4o\nif ready:\n    print('x')");

    updateCompareSelectionAndDraft({
      store,
      composerTextRef,
      draftScopeKey: scopeKey,
    });
    expect(composerTextRef.current).toBe("if ready:\n    print('x')");
    expect(setComposerText).toHaveBeenLastCalledWith("if ready:\n    print('x')");
    expect(readSessionDraft(scopeKey)).toBe("if ready:\n    print('x')");
  });

  it('prunes removed catalog models from compareModelIds state and MultiModelTargetPicker badge count', () => {
    const initial = ['claude-sonnet-4', 'removed-model', 'gpt-4o'];
    const pruned = pruneCompareModelIds(initial, CATALOG);
    expect(pruned).toEqual(['claude-sonnet-4', 'gpt-4o']);

    // Unchanged selection preserves array reference to avoid unnecessary React renders
    expect(pruneCompareModelIds(pruned, CATALOG)).toBe(pruned);

    // Empty catalog preserves fallback selection until models load
    expect(pruneCompareModelIds(initial, [])).toBe(initial);

    // Picker trigger count and active class ignore stale IDs not in active models
    const htmlWithOneValid = renderToStaticMarkup(
      createElement(MultiModelTargetPicker, {
        models: CATALOG,
        selectedModelIds: ['claude-sonnet-4', 'removed-model'],
        onChangeSelected: vi.fn(),
        open: false,
        onToggle: vi.fn(),
        onClose: vi.fn(),
        isEn: true,
        isMobile: false,
        composerCardRef: { current: null },
      }),
    );
    expect(htmlWithOneValid).toContain('Compare models (1 selected)');
    expect(htmlWithOneValid).toContain('<span class="compare-picker-count tabular">1</span>');
    expect(htmlWithOneValid).not.toContain('compare-picker-trigger active');

    const htmlWithZeroValid = renderToStaticMarkup(
      createElement(MultiModelTargetPicker, {
        models: CATALOG,
        selectedModelIds: ['removed-model-a', 'removed-model-b'],
        onChangeSelected: vi.fn(),
        open: false,
        onToggle: vi.fn(),
        onClose: vi.fn(),
        isEn: true,
        isMobile: false,
        composerCardRef: { current: null },
      }),
    );
    expect(htmlWithZeroValid).toContain('Compare 2 to 4 models in parallel');
    expect(htmlWithZeroValid).not.toContain('compare-picker-count');
  });
});
