/**
 * Behavioral regression tests for Web gateway first-screen chunk splitting
 * (`gateway-first-screen-chunk-split.test.ts`).
 * Covers:
 * 2. Pure `remoteComposerDockState` quote handoff, active dock delegation, and tenant cache reset cleanup.
 * 3. Active-locale-only loading in `storeToastMessages.ts` (`ensureStoreToastMessages` + `getActiveStoreMessages`).
 * 4. Isolation of `packages/protocol` from `osmat-plugins` in `vite.config.ts` and built gateway `index-*.js`.
 * Author: Tanner
 */
import fs from 'node:fs';
import path from 'node:path';
import { createElement, Suspense, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  activeDockByScope,
  addRemoteSessionQuote,
  getActiveComposerDockHandoff,
  inFlightSubmittedDraftByScope,
  migrateRemoteSessionQuotes,
  readRemoteSessionQuotes,
  writeRemoteSessionQuotes,
} from '../src/state/remoteComposerDockState';
import { clearPlatformTenantCaches } from '../src/lib/platformCacheReset';
import { LazySidechatSlot } from '../src/components/LazyStageSlot';
import { Sidechat } from '../src/components/Sidechat';
import type { OsmatProductStore } from '../src/types/product';
import viteConfig from '../vite.config';

interface HookState {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effectDeps: Array<unknown[] | undefined>;
  effectCleanups: Array<(() => void) | void>;
  cursor: number;
  refCursor: number;
  effectCursor: number;
}

function createHookHarness(): HookState {
  return {
    states: [],
    refs: [],
    effectDeps: [],
    effectCleanups: [],
    cursor: 0,
    refCursor: 0,
    effectCursor: 0,
  };
}

function renderWithHooks<Props, Output>(component: (props: Props) => Output, harness: HookState, props: Props): Output {
  const reactModule = require('react') as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: Record<string, unknown> | null };
  };
  const internals = reactModule.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  if (!internals) throw new Error('React internals unavailable');
  const prevH = internals.H;
  harness.cursor = 0;
  harness.refCursor = 0;
  harness.effectCursor = 0;
  const pendingEffects: Array<{ idx: number; fn: () => (() => void) | void; deps?: unknown[] }> = [];

  internals.H = {
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = harness.cursor++;
      if (!(idx in harness.states)) {
        harness.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        harness.states[idx] = typeof next === 'function'
          ? (next as (prev: T) => T)(harness.states[idx] as T)
          : next;
      };
      return [harness.states[idx] as T, setState];
    },
    useRef<T>(initial: T) {
      const idx = harness.refCursor++;
      if (!harness.refs[idx]) harness.refs[idx] = { current: initial };
      return harness.refs[idx];
    },
    useEffect(fn: () => (() => void) | void, deps?: unknown[]) {
      const idx = harness.effectCursor++;
      pendingEffects.push({ idx, fn, deps });
    },
    useLayoutEffect(fn: () => (() => void) | void, deps?: unknown[]) {
      const idx = harness.effectCursor++;
      pendingEffects.push({ idx, fn, deps });
    },
    useMemo<T>(factory: () => T) {
      return factory();
    },
    useCallback<T>(fn: T) {
      return fn;
    },
    useContext() {
      return null;
    },
    useId() {
      return 'test-id';
    },
    useSyncExternalStore<T>(_sub: unknown, getSnap: () => T) {
      return getSnap();
    },
  };

  try {
    const tree = component(props);
    for (const eff of pendingEffects) {
      const prevDeps = harness.effectDeps[eff.idx];
      const changed =
        !prevDeps ||
        !eff.deps ||
        prevDeps.length !== eff.deps.length ||
        eff.deps.some((d, i) => !Object.is(d, prevDeps[i]));
      if (changed) {
        harness.effectCleanups[eff.idx]?.();
        harness.effectDeps[eff.idx] = eff.deps;
        harness.effectCleanups[eff.idx] = eff.fn();
      }
    }
    return tree;
  } finally {
    internals.H = prevH;
  }
}

function unmountHookHarness(harness: HookState): void {
  for (const cleanup of harness.effectCleanups) {
    cleanup?.();
  }
  harness.effectCleanups = [];
}

function findElements(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
  const results: ReactElement<Record<string, unknown>>[] = [];
  const walk = (cur: unknown) => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (const item of cur) walk(item);
      return;
    }
    const el = cur as ReactElement<Record<string, unknown>>;
    if (predicate(el)) results.push(el);
    if (el.props && 'children' in el.props) walk(el.props.children);
  };
  walk(node);
  return results;
}

function makeSlotProps(sessionId: string, host: HTMLDivElement | null) {
  const store = {
    connectionMode: 'server-hub',
    gatewayBaseUrl: 'https://gateway.example.test',
    activeSession: {
      sessionId,
      title: `Session ${sessionId}`,
      createdAt: '2026-12-28T00:00:00Z',
      updatedAt: '2026-12-28T00:00:00Z',
      entries: [],
      activeLeafId: null,
    },
    settings: { agentHubAuthFingerprint: 'fp-1' },
  } as unknown as OsmatProductStore;
  return { store, host, isEn: true };
}

describe('lazy Sidechat sidebar', () => {
  const host = { nodeType: 1 } as HTMLDivElement;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function extractLazySidechatChild(tree: ReactNode): ReactElement<Record<string, unknown>> | null {
    const suspenseEl = findElements(tree, (el) => el.type === Suspense)[0];
    if (!suspenseEl) return null;
    const child = suspenseEl.props.children as ReactElement<Record<string, unknown>> | undefined;
    return child ?? null;
  }

  it('loads on first host attachment and keeps the lazy component while detached', () => {
    const harness = createHookHarness();
    const render = (target: HTMLDivElement | null) =>
      extractLazySidechatChild(renderWithHooks(LazySidechatSlot, harness, makeSlotProps('sess-a', target)));
    expect(render(null)).toBeNull();
    const opened = render(host)!;
    expect(opened.props.host).toBe(host);
    const closed = render(null)!;
    expect(closed.type).toBe(opened.type);
    expect(closed.props.host).toBeNull();
    expect(render(host)!.type).toBe(opened.type);
    const app = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
    expect(app).toMatch(/<LazySidechatSlot\b[^>]*key=\{JSON\.stringify\(\[activeKey,[^\]]*agentHub\.endpointKey/);
  });

  it('preserves Sidechat draft and history across same-session close/reopen and resets on session switch', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ text: 'Sidechat reply for A' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    let sidechatHarness = createHookHarness();
    const render = (sessionId: string, target: HTMLDivElement | null) => {
      const portal = renderWithHooks(Sidechat, sidechatHarness, makeSlotProps(sessionId, target));
      return portal?.children ?? null;
    };
    let sidechatTree = render('sess-a', host)!;
    expect(sidechatTree).not.toBeNull();

    // Type a question and submit to populate history.
    const textarea1 = findElements(sidechatTree, (el) => el.type === 'textarea')[0]!;
    (textarea1.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'First side question' } });
    sidechatTree = render('sess-a', host)!;
    const form = findElements(sidechatTree, (el) => el.type === 'form')[0]!;
    (form.props.onSubmit as (e: { preventDefault: () => void }) => void)({ preventDefault: () => {} });
    await vi.waitFor(() => {
      sidechatTree = render('sess-a', host)!;
      const questions = findElements(sidechatTree, (el) => el.type === 'p' && el.props.className === 'sidechat-question');
      expect(questions).toHaveLength(1);
      expect(questions[0]!.props.children).toBe('First side question');
      const replies = findElements(sidechatTree, (el) => el.props.content === 'Sidechat reply for A');
      expect(replies).toHaveLength(1);
    });

    // Type an unsent draft.
    const textarea2 = findElements(sidechatTree, (el) => el.type === 'textarea')[0]!;
    (textarea2.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'Unsent follow-up draft' } });
    sidechatTree = render('sess-a', host)!;
    expect(findElements(sidechatTree, (el) => el.type === 'textarea')[0]!.props.value).toBe('Unsent follow-up draft');

    // Close Sidechat in sess-a.
    expect(render('sess-a', null)).toBeNull();

    // Reopen Sidechat in sess-a: history and unsent draft must both survive.
    sidechatTree = render('sess-a', host)!;
    expect(findElements(sidechatTree, (el) => el.type === 'textarea')[0]!.props.value).toBe('Unsent follow-up draft');
    expect(findElements(sidechatTree, (el) => el.type === 'p' && el.props.className === 'sidechat-question')[0]!.props.children)
      .toBe('First side question');
    expect(findElements(sidechatTree, (el) => el.props.content === 'Sidechat reply for A')).toHaveLength(1);

    // Switch to sess-b: Sidechat unmounts; opening in sess-b starts with clean state.
    unmountHookHarness(sidechatHarness);
    sidechatHarness = createHookHarness();
    sidechatTree = render('sess-b', host)!;
    expect(findElements(sidechatTree, (el) => el.type === 'textarea')[0]!.props.value).toBe('');
    expect(findElements(sidechatTree, (el) => el.type === 'p' && el.props.className === 'sidechat-question')).toHaveLength(0);
    expect(findElements(sidechatTree, (el) => el.props.className === 'sidechat-empty')).toHaveLength(1);

    if (sidechatHarness) unmountHookHarness(sidechatHarness);
  });
});

describe('remoteComposerDockState pure quote handoff & tenant cache reset', () => {
  afterEach(() => {
    clearPlatformTenantCaches();
    activeDockByScope.clear();
  });

  it('persists, migrates, delegates to active dock, and clears on tenant reset', () => {
    const scopeA = 'ah:r1::hub-old';
    const scopeB = 'ah:r1::hub-new';

    expect(addRemoteSessionQuote(scopeA, 'Diff', '  const x = 1;  ', true)).toBe(true);
    expect(readRemoteSessionQuotes(scopeA)).toHaveLength(1);
    expect(readRemoteSessionQuotes(scopeA)[0]?.text).toBe('const x = 1;');

    expect(migrateRemoteSessionQuotes(scopeA, scopeB)).toBe(true);
    expect(readRemoteSessionQuotes(scopeA)).toHaveLength(0);
    expect(readRemoteSessionQuotes(scopeB)).toHaveLength(1);

    // Without overwriteIfPresent, existing target quotes block overwrite.
    writeRemoteSessionQuotes(scopeA, [{ id: 'q2', label: 'New', text: 'line 2' }]);
    expect(migrateRemoteSessionQuotes(scopeA, scopeB, false)).toBe(false);
    expect(migrateRemoteSessionQuotes(scopeA, scopeB, true)).toBe(true);
    expect(readRemoteSessionQuotes(scopeB)[0]?.text).toBe('line 2');

    // Active dock handoff & quote forwarding.
    const flush = vi.fn();
    const markMigrated = vi.fn();
    const addQuote = vi.fn();
    activeDockByScope.set(scopeB, {
      flush,
      markMigrated,
      syncAcceptedSubmit: vi.fn(),
      restoreRejectedSubmit: vi.fn(),
      appendQueuedDraft: vi.fn(() => true),
      addQuote,
    });
    const handoff = getActiveComposerDockHandoff(scopeB);
    expect(handoff).not.toBeNull();
    handoff!.flush();
    handoff!.markMigrated();
    expect(flush).toHaveBeenCalledTimes(1);
    expect(markMigrated).toHaveBeenCalledTimes(1);

    expect(addRemoteSessionQuote(scopeB, 'File', 'selected line', true)).toBe(true);
    expect(addQuote).toHaveBeenCalledWith('File', 'selected line');

    // Tenant cache reset clears quotes and in-flight submitted drafts.
    inFlightSubmittedDraftByScope.set(scopeB, 'pending prompt');
    clearPlatformTenantCaches();
    expect(readRemoteSessionQuotes(scopeB)).toHaveLength(0);
    expect(inFlightSubmittedDraftByScope.size).toBe(0);
  });
});

describe('storeToastMessages active-locale dynamic loading', () => {
  type GlobalWithPreload = typeof globalThis & {
    __OSMAT_TEST_I18N_PRELOAD__?: { zh: Record<string, unknown>; en: Record<string, unknown> };
  };
  const savedPreload = (globalThis as GlobalWithPreload).__OSMAT_TEST_I18N_PRELOAD__;

  afterEach(() => {
    (globalThis as GlobalWithPreload).__OSMAT_TEST_I18N_PRELOAD__ = savedPreload;
    vi.resetModules();
  });

  it('loads only the requested active locale toast catalog when un-preloaded', async () => {
    delete (globalThis as GlobalWithPreload).__OSMAT_TEST_I18N_PRELOAD__;
    vi.resetModules();

    const mod = await import('../src/i18n/storeToastMessages');
    const enCatalogLoaded = await mod.ensureStoreToastMessages('en');
    expect(enCatalogLoaded.toastSettingsSaved).toBe('Settings saved');
    expect(mod.getActiveStoreMessages(() => 'en').toastSettingsSaved).toBe('Settings saved');
    // Requesting zh before loading zh falls back to the already-loaded en catalog instead of throwing.
    expect(mod.getActiveStoreMessages(() => 'zh').toastSettingsSaved).toBe('Settings saved');

    const zhCatalogLoaded = await mod.ensureStoreToastMessages('zh');
    expect(zhCatalogLoaded.toastSettingsSaved).toBe('设置已保存');
    expect(mod.getActiveStoreMessages(() => 'zh').toastSettingsSaved).toBe('设置已保存');
  });
});

describe('gateway chunk isolation: packages/protocol vs osmat-plugins', () => {
  it('assigns packages/protocol to osmat-protocol separately from osmat-plugins', () => {
    const manualChunks = viteConfig.build?.rollupOptions?.output;
    const output = Array.isArray(manualChunks) ? manualChunks[0] : manualChunks;
    const fn = output?.manualChunks;
    expect(typeof fn).toBe('function');
    if (typeof fn === 'function') {
      const dummyMeta = {} as Parameters<typeof fn>[1];
      expect(fn('/app/Osmat/packages/protocol/src/index.ts', dummyMeta)).toBe('osmat-protocol');
      expect(fn('/app/Osmat/packages/plugins/src/http-resilience.ts', dummyMeta)).toBe('osmat-plugins');
    }
  });

  it('keeps unauthenticated index.js free of osmat-plugins static imports in built dist', () => {
    const assetsDir = path.resolve(import.meta.dirname, '../dist/assets');
    if (!fs.existsSync(assetsDir)) return;
    const entryJs = fs.readdirSync(assetsDir).find((file) => /^index-.*\.js$/.test(file));
    expect(entryJs).toBeDefined();
    const entryCode = fs.readFileSync(path.join(assetsDir, entryJs!), 'utf8');
    const staticImports = [...entryCode.matchAll(/from\s*["']\.\/([^"']+)["']/g)].map((m) => m[1]);
    expect(staticImports.some((imp) => /^osmat-plugins-/.test(imp))).toBe(false);
  });
});

describe('MultiModelTargetPicker & MultiModelSelectedBar lazy compare-cards.css loading', () => {
  afterEach(() => {
    vi.doUnmock('../src/styles/compare-cards.css');
    vi.resetModules();
  });

  it('loads compare-cards.css when staged models render without opening the picker', async () => {
    const cssLoaded = vi.fn();
    vi.resetModules();
    vi.doMock('../src/styles/compare-cards.css', () => {
      cssLoaded();
      return {};
    });

    const { MultiModelSelectedBar, MultiModelTargetPicker } = await import('../src/components/MultiModelTargetPicker');
    const SelectedBarInner = (MultiModelSelectedBar as unknown as { type: (p: Record<string, unknown>) => ReactElement | null }).type;
    const PickerInner = (MultiModelTargetPicker as unknown as { type: (p: Record<string, unknown>) => ReactElement | null }).type;
    const models = [
      { id: 'm1', displayName: 'Model One', provider: 'openai' },
      { id: 'm2', displayName: 'Model Two', provider: 'anthropic' },
    ];

    // Idle state (empty bar, closed picker with 0 selected) does not load compare-cards.css.
    const barHarness = createHookHarness();
    expect(renderWithHooks(SelectedBarInner as (p: Record<string, unknown>) => ReactElement, barHarness, {
      modelIds: [],
      models,
      isEn: true,
      onRemove: vi.fn(),
      onClear: vi.fn(),
    })).toBeNull();
    const pickerHarness = createHookHarness();
    renderWithHooks(PickerInner as (p: Record<string, unknown>) => ReactElement, pickerHarness, {
      models,
      selectedModelIds: [],
      onChangeSelected: vi.fn(),
      open: false,
      onToggle: vi.fn(),
      onClose: vi.fn(),
      isEn: true,
      isMobile: false,
      composerCardRef: { current: null },
    });
    await Promise.resolve();
    expect(cssLoaded).toHaveBeenCalledTimes(0);

    // Staging targets via @model: mentions mounts MultiModelSelectedBar and triggers compare-cards.css load.
    const barTree = renderWithHooks(SelectedBarInner as (p: Record<string, unknown>) => ReactElement, barHarness, {
      modelIds: ['m1', 'm2'],
      models,
      isEn: true,
      onRemove: vi.fn(),
      onClear: vi.fn(),
    });
    expect(findElements(barTree, (el) => el.props.className === 'compare-target-chip')).toHaveLength(2);
    await vi.waitFor(() => {
      expect(cssLoaded).toHaveBeenCalledTimes(1);
    });
  });
});
