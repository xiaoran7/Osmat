/**
 * Behavioral regression tests for composer preferences, popover focus, file picker, and lightbox:
 * 1. `rememberLocalMode` persists permission mode & strength profile for empty workspace (`""`, "No Project").
 * 2. `useComposerPopoverFocus` keeps the opening trigger when `triggerRef` flips on close render (`AgentHubComposerPopover`).
 * 3. `ComposerWorkspaceMenu` exposes `role="dialog"`, preserves desktop search focus, steps back on Escape, and restores anchor focus.
 * 4. `RemoteMessageImages` resets/clamps `activeIndex`, supports `ArrowLeft`/`ArrowRight`, and closes via Android Back (`useNativeModalDialog`).
 * 5. `ComposerAddMenuPopover` filters `!f.isDir` before slicing and `OsmatRemoteComposer` passes remote `workspaceLabel` during `activeRemoteLaunch`.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

type HookHarness = {
  cursor: number;
  states: unknown[];
  refs: Array<{ current: unknown }>;
  memos: Array<{ value: unknown; deps?: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void }>;
  pendingEffects: Array<{ index: number; create: () => void | (() => void); deps?: unknown[] }>;
};

let activeHarness: HookHarness | null = null;

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function createHookHarness(): HookHarness {
  return { cursor: 0, states: [], refs: [], memos: [], effects: [], pendingEffects: [] };
}

function flushEffects(h: HookHarness) {
  const queue = h.pendingEffects.splice(0);
  for (const item of queue) {
    const prev = h.effects[item.index];
    if (!prev || depsChanged(prev.deps, item.deps)) {
      if (typeof prev?.cleanup === 'function') prev.cleanup();
      h.effects[item.index] = { deps: item.deps, cleanup: item.create() };
    }
  }
}

function unmountHarness(h: HookHarness) {
  for (const eff of h.effects) {
    if (typeof eff?.cleanup === 'function') eff.cleanup();
  }
  h.effects.length = 0;
  h.pendingEffects.length = 0;
}

function renderWithHarness<T>(h: HookHarness, fn: () => T): T {
  const prev = activeHarness;
  activeHarness = h;
  h.cursor = 0;
  h.pendingEffects.length = 0;
  try {
    return fn();
  } finally {
    activeHarness = prev;
  }
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const h = activeHarness;
      if (!h) return actual.useState(initial);
      const idx = h.cursor++;
      if (!(idx in h.states)) {
        h.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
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
    useMemo<T>(factory: () => T, deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useMemo(factory, deps);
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
    useEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useLayoutEffect(create: () => void | (() => void), deps?: unknown[]) {
      const h = activeHarness;
      if (!h) return actual.useLayoutEffect(create, deps);
      h.pendingEffects.push({ index: h.cursor++, create, deps });
    },
    useId() {
      return activeHarness ? `:r${activeHarness.cursor++}:` : actual.useId();
    },
    useSyncExternalStore<T>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ) {
      const h = activeHarness;
      if (!h) return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      const idx = h.cursor++;
      const prev = h.effects[idx];
      if (!prev || !Object.is(prev.deps?.[0], subscribe)) {
        if (typeof prev?.cleanup === 'function') prev.cleanup();
        h.effects[idx] = { deps: [subscribe], cleanup: subscribe(() => {}) };
      }
      return getSnapshot();
    },
  };
});

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return { ...actual, createPortal: (children: unknown) => children };
});

vi.mock('../src/i18n/messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/i18n/messages')>();
  return { ...actual, useI18n: () => ({ locale: 'en' as const, setLocale: () => {}, t: actual.MESSAGES.en }) };
});

import { AgentHubComposerPopover } from '../src/components/ComposerRemoteControls';
import { ComposerImageTray } from '../src/components/ComposerAuxiliaryBars';
import { ComposerAddMenuPopover } from '../src/components/ComposerToolsPopovers';
import { ComposerWorkspaceMenu } from '../src/components/ComposerWorkspaceMenu';
import { OsmatRemoteComposer } from '../src/components/OsmatRemoteComposer';
import { RemoteMessageImages, type RemoteMessageImagesProps } from '../src/components/RemoteMessageImages';
import { localComposerDefaults, readLocalMode, rememberLocalMode } from '../src/state/composerPreferences';
import type { ComposerImageAttachment, OsmatProductStore } from '../src/types/product';
import { consumeTopOverlayBack, hasActiveOverlayBack } from '../src/utils/overlayBackStack';
import {
  buildFakeTree,
  extractText,
  type FakeElement,
  findElements,
  findListeningContainer,
  setupFakeDom,
} from './helpers/composerLightboxDomHarness';

afterEach(() => {
  activeHarness = null;
  vi.unstubAllGlobals();
});

describe('1. rememberLocalMode empty workspace persistence', () => {
  it('persists pi-sovereign and strong-pi for empty workspace ("") and reloads cleanly', () => {
    setupFakeDom();
    rememberLocalMode('osmat', '', 'pi-sovereign', 'strong-pi');
    expect(readLocalMode('osmat', '', 'omo-guarded')).toEqual({
      harnessMode: 'pi-sovereign',
      strengthProfile: 'strong-pi',
    });

    const defaults = localComposerDefaults(
      {
        models: [{ id: 'gpt-5', displayName: 'GPT-5', provider: 'openai', contextWindow: 128_000, supportsVision: true, supportsTools: true }],
        agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
        settings: { defaultModelId: 'gpt-5', defaultHarnessMode: 'omo-guarded' } as OsmatProductStore['settings'],
        workspaces: [],
        hostCapabilities: { workspaceRoot: '/repo', platform: 'win32' } as OsmatProductStore['hostCapabilities'],
      },
      'osmat',
      '',
    );
    expect(defaults.workspacePath).toBe('');
    expect(defaults.harnessMode).toBe('pi-sovereign');
    expect(defaults.strengthProfile).toBe('strong-pi');
  });
});

describe('2. useComposerPopoverFocus Escape trigger restoration on triggerRef flip', () => {
  it('restores focus to plusBtnRef when AgentHubComposerPopover switches triggerRef to permBtnRef on close', () => {
    const { makeEl, getActive, setActive } = setupFakeDom();
    const plusBtn = makeEl('button');
    const permBtn = makeEl('button');
    const plusBtnRef = { current: plusBtn as unknown as HTMLElement };
    const permBtnRef = { current: permBtn as unknown as HTMLElement };
    const popoverRef = { current: null as HTMLDivElement | null };

    const h = createHookHarness();
    let openPopover: 'attach' | 'perm' | null = 'attach';
    const onClose = vi.fn(() => { openPopover = null; });

    const render = () => {
      const tree = renderWithHarness(h, () =>
        AgentHubComposerPopover({
          openPopover,
          popoverRef,
          // Mirrors AgentHubComposer.tsx:L768-L771
          triggerRef: openPopover === 'attach' ? plusBtnRef : permBtnRef,
          popoverStyle: { position: 'fixed', bottom: 80, left: 12 },
          isEn: true,
          permissionMode: 'auto',
          onUploadImages: () => {},
          onUploadFiles: () => {},
          onOpenSlash: () => {},
          onSelectPermission: () => {},
          onClose,
        }),
      );
      const root = buildFakeTree(tree, makeEl);
      flushEffects(h);
      return root;
    };

    setActive(plusBtn);
    const root = render();
    const container = findListeningContainer(root);
    expect(container).not.toBeNull();
    expect(container!.contains(getActive())).toBe(true);

    container!.dispatch('keydown', { key: 'Escape', target: getActive(), preventDefault: vi.fn() });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(openPopover).toBeNull();

    // Close render flips triggerRef to permBtnRef while open is false
    render();
    expect(getActive()).toBe(plusBtn);
    unmountHarness(h);
  });
});

describe('3. ComposerWorkspaceMenu dialog semantics, search focus, and Escape stepping', () => {
  it('renders role="dialog", focuses desktop search input, steps back sub-views on Escape, and restores anchor focus', () => {
    const { makeEl, getActive, setActive } = setupFakeDom();
    const anchorBtn = makeEl('button');
    const anchorWrap = makeEl('div').append(anchorBtn);
    const cardRef = { current: makeEl('div') as unknown as HTMLElement };
    const onClose = vi.fn();

    const store = {
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'win32', workspaceRoot: '/repo' },
      workspaces: [{ id: 'ws-1', path: '/repo', label: 'repo', exists: true }],
      selectedWorkspacePath: '/repo',
      activeSession: null,
      browseWorkspaceDir: vi.fn(async () => ({ ok: true, currentPath: '/repo', entries: [], roots: ['/'] })),
      selectWorkspacePath: vi.fn(async () => ({ ok: true })),
      refreshBootstrap: vi.fn(async () => {}),
      openContextSidebar: vi.fn(),
      setSettingsOpen: vi.fn(),
    } as unknown as OsmatProductStore;

    const h = createHookHarness();
    try {
      const render = () => {
        const tree = renderWithHarness(h, () =>
          ComposerWorkspaceMenu({
            store,
            isMobile: false,
            anchorRef: { current: anchorWrap as unknown as HTMLElement },
            composerCardRef: cardRef,
            currentWsPath: '/repo',
            currentWsLabel: 'repo',
            initialMode: 'workspaces',
            onClose,
          }),
        );
        const root = buildFakeTree(tree, makeEl);
        flushEffects(h);
        return { tree, root };
      };

      setActive(anchorBtn);
      // First render measures boxStyle, second render mounts focus hook as ready
      render();
      let { tree, root } = render();

      const dialogEl = findElements(tree, (el) => el.props['data-composer-popover'] === 'workspace')[0]!;
      expect(dialogEl.props.role).toBe('dialog');
      expect(dialogEl.props.tabIndex).toBe(-1);

      const container = findListeningContainer(root);
      expect(container).not.toBeNull();

      const searchEl = root!.querySelector('input[type="search"]:not(:disabled)');
      expect(searchEl).not.toBeNull();
      expect(getActive()).toBe(searchEl);

      // Enter 'browse' sub-view by clicking "New Project"
      const newProjectBtn = findElements(tree, (el) => el.type === 'button' && extractText(el).includes('New Project'))[0]!;
      (newProjectBtn.props.onClick as () => void)();
      ({ tree, root } = render());
      const browserEl = findElements(tree, (el) => typeof el.type === 'function' && (el.type as { name?: string }).name === 'ComposerWorkspaceBrowser')[0];
      expect(browserEl).toBeDefined();
      const browserHarness = createHookHarness();
      try {
        const browserTree = renderWithHarness(browserHarness, () =>
          (browserEl!.type as (p: Record<string, unknown>) => ReactElement)(browserEl!.props),
        );
        expect(extractText(browserTree)).toContain('Browse…');
      } finally {
        unmountHarness(browserHarness);
      }

      // First Escape steps back to 'workspaces' without closing
      findListeningContainer(root)!.dispatch('keydown', { key: 'Escape', target: getActive(), preventDefault: vi.fn() });
      expect(onClose).not.toHaveBeenCalled();

      ({ tree, root } = render());
      const restoredSearch = root!.querySelector('input[type="search"]:not(:disabled)');
      expect(restoredSearch).not.toBeNull();
      expect(getActive()).toBe(restoredSearch);

      // Second Escape closes and restores focus to anchorBtn on unmount
      findListeningContainer(root)!.dispatch('keydown', { key: 'Escape', target: getActive(), preventDefault: vi.fn() });
      expect(onClose).toHaveBeenCalledTimes(1);
      unmountHarness(h);
      expect(getActive()).toBe(anchorBtn);
    } finally {
      unmountHarness(h);
    }
  });
});

describe('4. RemoteMessageImages lightbox reset, clamping, stable IDs, arrow navigation, and Android Back', () => {
  const RawImages = (RemoteMessageImages as unknown as { type: (p: Record<string, unknown>) => ReactElement | null }).type;

  const makeLegacyImg = (tag: string) => ({ media_type: 'image/png' as const, data: `DATA_${tag}` });
  const makeImg = (id: string, data = `DATA_${id}`, name = `${id}.png`) => ({
    id,
    name,
    media_type: 'image/png' as const,
    data,
  });

  function mountRemoteImagesHarness(initialImages: NonNullable<RemoteMessageImagesProps['images']>) {
    const { makeEl } = setupFakeDom();
    const h = createHookHarness();
    let images = initialImages;
    let dialogNode: FakeElement | null = null;

    const render = () => {
      const tree = renderWithHarness(h, () => RawImages({ images, align: 'composer', isEn: true }));
      const root = buildFakeTree(tree, makeEl);
      const nextDialog = root ? (root.tagName === 'DIALOG' ? root : root.children.find((c) => c.tagName === 'DIALOG') ?? null) : null;
      if (nextDialog) {
        if (dialogNode) {
          // Preserve open state and listeners across re-renders of the same mounted <dialog>
          nextDialog.open = dialogNode.open;
          nextDialog.listeners = dialogNode.listeners;
        }
        dialogNode = nextDialog;
        // Re-bind dialogRef to persistent fake node
        const dialogReact = findElements(tree, (el) => el.type === 'dialog')[0];
        const refObj = dialogReact?.props?.ref as { current: unknown } | undefined;
        if (refObj) refObj.current = dialogNode;
      } else {
        dialogNode = null;
      }
      flushEffects(h);
      return tree;
    };

    return {
      render,
      setImages: (next: NonNullable<RemoteMessageImagesProps['images']>) => { images = next; },
      getDialog: () => dialogNode,
      unmount: () => unmountHarness(h),
    };
  }

  it('clamps activeIndex for legacy images without id, navigates with ArrowLeft/ArrowRight, closes on Android Back, and resets when cleared', () => {
    const runner = mountRemoteImagesHarness([makeLegacyImg('1'), makeLegacyImg('2'), makeLegacyImg('3')]);

    // Open lightbox on 3rd image (index 2)
    let tree = runner.render();
    const thumbs = findElements(tree, (el) => el.type === 'button' && el.props.className === 'ah-msg-image-btn');
    expect(thumbs).toHaveLength(3);
    (thumbs[2]!.props.onClick as () => void)();
    tree = runner.render();
    expect(runner.getDialog()?.open).toBe(true);
    let lightboxImg = findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')[0]!;
    expect(lightboxImg.props.src).toBe('data:image/png;base64,DATA_3');

    // Shrink legacy images to 2 items -> activeIndex clamps to 1 (DATA_2)
    runner.setImages([makeLegacyImg('1'), makeLegacyImg('2')]);
    tree = runner.render();
    expect(runner.getDialog()?.open).toBe(true);
    lightboxImg = findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')[0]!;
    expect(lightboxImg.props.src).toBe('data:image/png;base64,DATA_2');

    // ArrowRight cycles 1 -> 0 (DATA_1); ArrowLeft cycles 0 -> 1 (DATA_2)
    let dialogEl = findElements(tree, (el) => el.type === 'dialog')[0]!;
    const preventRight = vi.fn();
    (dialogEl.props.onKeyDown as (e: Record<string, unknown>) => void)({ key: 'ArrowRight', preventDefault: preventRight });
    expect(preventRight).toHaveBeenCalledTimes(1);
    tree = runner.render();
    lightboxImg = findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')[0]!;
    expect(lightboxImg.props.src).toBe('data:image/png;base64,DATA_1');

    dialogEl = findElements(tree, (el) => el.type === 'dialog')[0]!;
    const preventLeft = vi.fn();
    (dialogEl.props.onKeyDown as (e: Record<string, unknown>) => void)({ key: 'ArrowLeft', preventDefault: preventLeft });
    expect(preventLeft).toHaveBeenCalledTimes(1);
    tree = runner.render();
    lightboxImg = findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')[0]!;
    expect(lightboxImg.props.src).toBe('data:image/png;base64,DATA_2');

    // Android Back closes dialog via useNativeModalDialog overlay back stack
    expect(hasActiveOverlayBack()).toBe(true);
    expect(consumeTopOverlayBack()).toBe(true);
    expect(runner.getDialog()?.open).toBe(false);
    tree = runner.render();
    expect(findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')).toHaveLength(0);

    // Re-open on index 0, clear images to [], then add a new image -> lightbox must NOT reopen
    const thumbs2 = findElements(tree, (el) => el.type === 'button' && el.props.className === 'ah-msg-image-btn');
    (thumbs2[0]!.props.onClick as () => void)();
    tree = runner.render();
    expect(runner.getDialog()?.open).toBe(true);

    runner.setImages([]);
    tree = runner.render();
    expect(tree).toBeNull();
    expect(hasActiveOverlayBack()).toBe(false);

    runner.setImages([makeLegacyImg('4')]);
    tree = runner.render();
    expect(runner.getDialog()?.open).toBe(false);
    expect(findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')).toHaveLength(0);
    runner.unmount();
  });

  it('forwards id and name from ComposerImageTray and preserves subsequent thumbnail keys when removing index 0', () => {
    const hTray = createHookHarness();
    const hImages = createHookHarness();
    const onRemove = vi.fn();
    const initialAttachments: ComposerImageAttachment[] = [
      { id: 'att-a', name: 'first.png', mediaType: 'image/png', dataBase64: 'SAME_PAYLOAD', sizeBytes: 12 },
      { id: 'att-b', name: 'second.png', mediaType: 'image/png', dataBase64: 'SAME_PAYLOAD', sizeBytes: 12 },
      { id: 'att-c', name: 'third.png', mediaType: 'image/png', dataBase64: 'DATA_C', sizeBytes: 6 },
    ];

    const trayBefore = renderWithHarness(hTray, () => ComposerImageTray({ images: initialAttachments, onRemove }));
    expect(trayBefore.type).toBe(RemoteMessageImages);
    const previewsBefore = (trayBefore.props as RemoteMessageImagesProps).images!;
    expect(previewsBefore).toEqual([
      { id: 'att-a', name: 'first.png', media_type: 'image/png', data: 'SAME_PAYLOAD' },
      { id: 'att-b', name: 'second.png', media_type: 'image/png', data: 'SAME_PAYLOAD' },
      { id: 'att-c', name: 'third.png', media_type: 'image/png', data: 'DATA_C' },
    ]);

    const imagesBefore = renderWithHarness(hImages, () =>
      RawImages({ images: previewsBefore, align: 'composer', isEn: true, onRemove: (idx: number) => onRemove(initialAttachments[idx]!.id) }),
    );
    const wrappersBefore = findElements(imagesBefore, (el) => el.type === 'div' && el.props.className === 'composer-image-thumbnail');
    expect(wrappersBefore.map((el) => el.key)).toEqual(['att-a', 'att-b', 'att-c']);

    const remainingAttachments = initialAttachments.slice(1);
    const trayAfter = renderWithHarness(hTray, () => ComposerImageTray({ images: remainingAttachments, onRemove }));
    const previewsAfter = (trayAfter.props as RemoteMessageImagesProps).images!;
    const imagesAfter = renderWithHarness(hImages, () =>
      RawImages({ images: previewsAfter, align: 'composer', isEn: true, onRemove: (idx: number) => onRemove(remainingAttachments[idx]!.id) }),
    );
    const wrappersAfter = findElements(imagesAfter, (el) => el.type === 'div' && el.props.className === 'composer-image-thumbnail');
    expect(wrappersAfter.map((el) => el.key)).toEqual(['att-b', 'att-c']);

    unmountHarness(hTray);
    unmountHarness(hImages);
  });

  it('keeps open lightbox anchored to the same photo when an earlier image is removed and closes cleanly when the active photo is removed', () => {
    const runner = mountRemoteImagesHarness([makeImg('img-a'), makeImg('img-b'), makeImg('img-c')]);

    // Open lightbox on 2nd image (img-b)
    let tree = runner.render();
    const thumbs = findElements(tree, (el) => el.type === 'button' && el.props.className === 'ah-msg-image-btn');
    (thumbs[1]!.props.onClick as () => void)();
    tree = runner.render();
    expect(runner.getDialog()?.open).toBe(true);
    let lightboxImg = findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')[0]!;
    expect(lightboxImg.props.src).toBe('data:image/png;base64,DATA_img-b');

    // Remove earlier image (img-a) -> lightbox stays on img-b instead of jumping to img-c
    runner.setImages([makeImg('img-b'), makeImg('img-c')]);
    tree = runner.render();
    expect(runner.getDialog()?.open).toBe(true);
    lightboxImg = findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')[0]!;
    expect(lightboxImg.props.src).toBe('data:image/png;base64,DATA_img-b');

    // ArrowRight from img-b (now index 0) moves to img-c (index 1)
    const dialogEl = findElements(tree, (el) => el.type === 'dialog')[0]!;
    (dialogEl.props.onKeyDown as (e: Record<string, unknown>) => void)({ key: 'ArrowRight', preventDefault: vi.fn() });
    tree = runner.render();
    lightboxImg = findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')[0]!;
    expect(lightboxImg.props.src).toBe('data:image/png;base64,DATA_img-c');

    // Remove currently previewed photo (img-c) -> lightbox closes cleanly
    runner.setImages([makeImg('img-b')]);
    tree = runner.render();
    expect(runner.getDialog()?.open).toBe(false);
    expect(hasActiveOverlayBack()).toBe(false);
    expect(findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')).toHaveLength(0);

    // Adding a new image afterward does not reopen the closed lightbox
    runner.setImages([makeImg('img-b'), makeImg('img-c')]);
    tree = runner.render();
    expect(runner.getDialog()?.open).toBe(false);
    expect(findElements(tree, (el) => el.type === 'img' && el.props.className === 'ah-image-lightbox-img')).toHaveLength(0);

    runner.unmount();
  });
});

describe('5. ComposerAddMenuPopover directory-only roots & remote workspace label', () => {
  it('shows empty state on directory-only roots and preserves files appearing after 40 leading directories', async () => {
    const { makeEl } = setupFakeDom();
    const triggerWrap = makeEl('div').append(makeEl('button'));
    const cardRef = { current: makeEl('div') as unknown as HTMLElement };

    let treeEntries: Array<{ path: string; isDir: boolean }> = [
      { path: 'apps', isDir: true },
      { path: 'packages', isDir: true },
    ];
    const store = {
      skills: [],
      checkpoints: [],
      listWorkspaceTree: vi.fn(async () => treeEntries),
      readWorkspaceFile: vi.fn(async () => ({ ok: false })),
      openContextSidebar: vi.fn(),
      addQuote: vi.fn(),
      pushToast: vi.fn(),
    } as unknown as OsmatProductStore;

    const h = createHookHarness();
    const render = () => {
      const tree = renderWithHarness(h, () =>
        ComposerAddMenuPopover({
          store,
          currentWsLabel: 'Workstation · RemoteApp',
          onTriggerFileUpload: () => {},
          onTriggerPhotoUpload: () => {},
          onOpenWorkspacePicker: () => {},
          isMobile: false,
          anchorRef: { current: triggerWrap as unknown as HTMLElement },
          composerCardRef: cardRef,
          onClose: () => {},
        }),
      );
      buildFakeTree(tree, makeEl);
      flushEffects(h);
      return tree;
    };

    let tree = render();
    // Verify remote workspace label renders on Folder item
    const folderBtn = findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Folder'))[0]!;
    expect(extractText(folderBtn)).toContain('Workstation · RemoteApp');

    // Open workspace files on a directory-only root -> shows empty state
    const filesBtn = findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Context Mentions'))[0]!;
    (filesBtn.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    tree = render();
    expect(extractText(tree)).toContain('Select a workspace folder first or connect local hub.');
    expect(findElements(tree, (el) => el.props.className === 'composer-ws-dir-row')).toHaveLength(0);

    // Go back, then open with 45 leading dirs + 2 files -> both files are rendered
    const backBtn = findElements(tree, (el) => el.type === 'button' && el.props.className === 'remote-card-mini-copy')[0]!;
    (backBtn.props.onClick as () => void)();
    tree = render();

    treeEntries = [
      ...Array.from({ length: 45 }, (_, i) => ({ path: `dir-${i}`, isDir: true })),
      { path: 'README.md', isDir: false },
      { path: 'package.json', isDir: false },
    ];
    const filesBtn2 = findElements(tree, (el) => el.type === 'button' && extractText(el).includes('Context Mentions'))[0]!;
    (filesBtn2.props.onClick as () => void)();
    await new Promise((r) => setTimeout(r, 0));
    tree = render();
    const fileRows = findElements(tree, (el) => el.props.className === 'composer-ws-dir-row');
    expect(fileRows.map((row) => extractText(row))).toEqual(['README.md', 'package.json']);
    unmountHarness(h);
  });

  it('passes active remote workspace label from OsmatRemoteComposer to ComposerAddMenuPopover', () => {
    setupFakeDom();
    const RawComposer = (OsmatRemoteComposer as unknown as { type: (p: Record<string, unknown>) => ReactElement }).type;
    const h = createHookHarness();
    const store = {
      activeSession: null,
      connectionMode: 'server-hub',
      hostCapabilities: { platform: 'win32', workspaceRoot: '/local/osmat' },
      selectedWorkspacePath: '/local/osmat',
      workspaces: [{ id: 'ws-local', path: '/local/osmat', label: 'osmat', exists: true }],
      models: [{ id: 'gpt-5', displayName: 'GPT-5', provider: 'openai', contextWindow: 128_000, supportsVision: true, supportsTools: true }],
      agents: [{ id: 'osmat', label: 'Osmat', kind: 'builtin', available: true, launchable: true }],
      selectedModelId: 'gpt-5',
      selectedAgentId: 'osmat',
      effortLevel: '',
      harnessMode: 'omo-guarded',
      strengthProfile: 'auto',
      skills: [],
      checkpoints: [],
      quotes: [],
      attachedImages: [],
      queuedPrompt: '',
      queuedPrompts: [],
      pendingApproval: null,
      streamingRun: null,
      setComposerText: vi.fn(),
      setSelectedAgentId: vi.fn(),
      setEffortLevel: vi.fn(),
      selectWorkspacePath: vi.fn(async () => ({ ok: true })),
      pushToast: vi.fn(),
      removeQuote: vi.fn(),
      enqueuePrompt: vi.fn(),
      resolvePendingApproval: vi.fn(),
      openContextSidebar: vi.fn(),
      setSettingsOpen: vi.fn(),
      listWorkspaceTree: vi.fn(async () => []),
      readWorkspaceFile: vi.fn(async () => ({ ok: false })),
      abortRun: vi.fn(),
    } as unknown as OsmatProductStore;

    const render = () => {
      const tree = renderWithHarness(h, () =>
        RawComposer({
          store,
          isMobile: false,
          initialRemoteLaunchTarget: {
            runnerId: 'runner-pc',
            runnerName: 'DevPC',
            workspacePath: 'ws-remote',
            displayPath: '/srv/remote-app',
            label: 'remote-app',
            agentType: 'codex',
            agentLabel: 'Codex',
          },
        }),
      );
      flushEffects(h);
      return tree;
    };

    let tree = render();
    // Click the '+' add context button to open ComposerAddMenuPopover
    const addBtn = findElements(tree, (el) => el.type === 'button' && String(el.props.className ?? '').includes('is-add-plus'))[0]!;
    (addBtn.props.onClick as () => void)();
    tree = render();

    const addPopover = findElements(tree, (el) => el.type === ComposerAddMenuPopover)[0]!;
    expect(addPopover).toBeDefined();
    expect(addPopover.props.currentWsLabel).toBe('DevPC · remote-app');
    unmountHarness(h);
  });
});
