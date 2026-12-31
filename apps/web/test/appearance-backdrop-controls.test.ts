/**
 * Appearance & Backdrop Studio Accessibility and Resilience Tests
 * (`appearance-backdrop-controls.test.ts`).
 * Covers:
 * 1. Accent color radiogroup roving tabIndex and ArrowLeft/ArrowRight/Home/End focus + selection.
 * 2. RangeSliderRow disabled forwarding and veil slider disabled state in `none` mode.
 * 3. Custom media `onError` handlers and clean healthy state (no premature alert banner).
 * 4. `prefers-reduced-motion: reduce` video `autoPlay`/`loop` gating in preview and backdrop.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { DynamicBackdrop } from '../src/components/DynamicBackdrop';
import { SettingsAppearanceSection } from '../src/components/SettingsAppearanceSection';
import { RangeSliderRow, SettingsBackgroundSheet } from '../src/components/SettingsBackgroundSheet';
import { DEFAULT_UI_PREFS, type OsmatUiPreferences } from '../src/state/uiPreferences';
import {
  applyUiPrefsToDom,
  probeCustomMediaLoadable,
  setRuntimeBackdropMediaUnavailable,
} from '../src/state/uiPrefsAppearance';

type AnyEl = ReactElement<Record<string, unknown>>;

function collectElements(node: ReactNode, predicate: (el: AnyEl) => boolean, acc: AnyEl[] = []): AnyEl[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, acc);
    return acc;
  }
  if (!isValidElement(node)) return acc;
  const el = node as AnyEl;
  if (predicate(el)) acc.push(el);
  if (el.props && 'children' in el.props) {
    collectElements(el.props.children as ReactNode, predicate, acc);
  }
  return acc;
}

function makePrefs(overrides: Partial<OsmatUiPreferences> = {}): OsmatUiPreferences {
  return {
    ...DEFAULT_UI_PREFS,
    ...overrides,
    background: {
      ...DEFAULT_UI_PREFS.background,
      ...(overrides.background ?? {}),
    },
  };
}

function stubReducedMotion(matches: boolean) {
  vi.stubGlobal('window', {
    matchMedia: vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? matches : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
}

describe('SettingsAppearanceSection accent color radiogroup roving focus', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('exposes tabIndex=0 only on the checked accent swatch and tabIndex=-1 on the other 6', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SettingsAppearanceSection, {
          themeMode: 'light',
          onThemeModeChange: () => {},
          prefs: makePrefs({ accent: 'teal' }),
          updateUiPrefs: () => {},
          customMediaObjectUrl: '',
          setCustomMediaObjectUrl: () => {},
          onToast: () => {},
        }),
      ),
    );

    const swatchMatches = [...html.matchAll(/<button[^>]*class="ht-swatch-btn[^"]*"[^>]*>/g)].map((m) => m[0]);
    expect(swatchMatches).toHaveLength(7);

    const focusable = swatchMatches.filter((tag) => tag.includes('tabindex="0"'));
    const nonFocusable = swatchMatches.filter((tag) => tag.includes('tabindex="-1"'));
    expect(focusable).toHaveLength(1);
    expect(nonFocusable).toHaveLength(6);
    expect(focusable[0]).toContain('aria-checked="true"');
    expect(focusable[0]).toContain('aria-label="Teal"');
  });

  it('handles ArrowRight, ArrowLeft (with wrap-around), Home, and End with focus movement', () => {
    let currentPrefs = makePrefs({ accent: 'osmanthus' });
    const focusedIds: string[] = [];
    vi.stubGlobal('document', {
      documentElement: { dataset: { theme: 'light' } },
      getElementById: (id: string) => ({ focus: () => { focusedIds.push(id); } }),
    });

    const renderSwatches = () => {
      let tree: ReactNode = null;
      function Inspector() {
        tree = SettingsAppearanceSection({
          themeMode: 'light',
          onThemeModeChange: () => {},
          prefs: currentPrefs,
          updateUiPrefs: (updater) => {
            currentPrefs = updater(currentPrefs);
          },
          customMediaObjectUrl: '',
          setCustomMediaObjectUrl: () => {},
          onToast: () => {},
        });
        return null;
      }
      renderToStaticMarkup(
        createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(Inspector)),
      );
      return collectElements(tree, (el) => el.type === 'button' && el.props.role === 'radio');
    };

    const swatches = renderSwatches();
    expect(swatches).toHaveLength(7);
    expect(swatches[0]!.props.tabIndex).toBe(0);
    expect(swatches.slice(1).every((b) => b.props.tabIndex === -1)).toBe(true);

    // ArrowRight from index 0 (osmanthus) -> index 1 (amber)
    const rightEvt = { key: 'ArrowRight', preventDefault: vi.fn() };
    (swatches[0]!.props.onKeyDown as (e: unknown) => void)(rightEvt);
    expect(rightEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(currentPrefs.accent).toBe('amber');
    expect(focusedIds.at(-1)).toBe(swatches[1]!.props.id);

    // ArrowLeft from index 0 wraps to index 6 (rose)
    const leftWrapEvt = { key: 'ArrowLeft', preventDefault: vi.fn() };
    (swatches[0]!.props.onKeyDown as (e: unknown) => void)(leftWrapEvt);
    expect(leftWrapEvt.preventDefault).toHaveBeenCalledTimes(1);
    expect(currentPrefs.accent).toBe('rose');
    expect(focusedIds.at(-1)).toBe(swatches[6]!.props.id);

    // End from index 1 -> index 6 (rose)
    const endEvt = { key: 'End', preventDefault: vi.fn() };
    (swatches[1]!.props.onKeyDown as (e: unknown) => void)(endEvt);
    expect(currentPrefs.accent).toBe('rose');
    expect(focusedIds.at(-1)).toBe(swatches[6]!.props.id);

    // Home from index 6 -> index 0 (osmanthus)
    const homeEvt = { key: 'Home', preventDefault: vi.fn() };
    (swatches[6]!.props.onKeyDown as (e: unknown) => void)(homeEvt);
    expect(currentPrefs.accent).toBe('osmanthus');
    expect(focusedIds.at(-1)).toBe(swatches[0]!.props.id);
  });
});

describe('RangeSliderRow and SettingsBackgroundSheet veil slider disabling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('forwards disabled to <input type="range"> and blocks onChange when disabled', () => {
    const onChange = vi.fn();
    const disabledHtml = renderToStaticMarkup(
      createElement(RangeSliderRow, {
        label: 'Backdrop Veil',
        valueText: '14%',
        min: 0,
        max: 75,
        step: 1,
        value: 14,
        disabled: true,
        onChange,
      }),
    );
    expect(disabledHtml).toContain('type="range"');
    expect(disabledHtml).toContain('disabled=""');

    const tree = RangeSliderRow({
      label: 'Backdrop Veil',
      valueText: '14%',
      min: 0,
      max: 75,
      step: 1,
      value: 14,
      disabled: true,
      onChange,
    });
    const input = collectElements(tree, (el) => el.type === 'input')[0]!;
    expect(input.props.disabled).toBe(true);
    (input.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '24' } });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('disables the veil slider in SettingsBackgroundSheet when bg.mode is none and enables it otherwise', () => {
    const renderSheet = (mode: 'none' | 'default') =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale: 'en', setLocale: () => {} },
          createElement(SettingsBackgroundSheet, {
            open: true,
            inline: true,
            resolvedTheme: 'light',
            onClose: () => {},
            prefs: makePrefs({ surfaceStyle: 'solid', background: { ...DEFAULT_UI_PREFS.background, mode, veilPct: 14 } }),
            updateUiPrefs: () => {},
            customMediaObjectUrl: '',
            setCustomMediaObjectUrl: () => {},
            onToast: () => {},
          }),
        ),
      );

    const noneHtml = renderSheet('none');
    const noneRangeTags = [...noneHtml.matchAll(/<input[^>]*type="range"[^>]*>/g)].map((m) => m[0]);
    expect(noneRangeTags).toHaveLength(1);
    expect(noneRangeTags[0]).toContain('disabled=""');

    const defaultHtml = renderSheet('default');
    const defaultRangeTags = [...defaultHtml.matchAll(/<input[^>]*type="range"[^>]*>/g)].map((m) => m[0]);
    expect(defaultRangeTags).toHaveLength(1);
    expect(defaultRangeTags[0]).not.toContain('disabled');
  });
});

describe('Custom media onError wiring and prefers-reduced-motion video gating', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('wires onError on preview media and omits role="alert" when no error has occurred', () => {
    let sheetTree: ReactNode = null;
    const prefs = makePrefs({
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        mediaExternalUrl: 'https://example.invalid/broken.png',
      },
    });
    function SheetInspector() {
      sheetTree = SettingsBackgroundSheet({
        open: true,
        inline: true,
        resolvedTheme: 'dark',
        onClose: () => {},
        prefs,
        updateUiPrefs: () => {},
        customMediaObjectUrl: '',
        setCustomMediaObjectUrl: () => {},
        onToast: () => {},
      });
      return null;
    }

    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SettingsBackgroundSheet, {
          open: true,
          inline: true,
          resolvedTheme: 'dark',
          onClose: () => {},
          prefs,
          updateUiPrefs: () => {},
          customMediaObjectUrl: '',
          setCustomMediaObjectUrl: () => {},
          onToast: () => {},
        }),
      ),
    );
    expect(html).not.toContain('role="alert"');

    renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(SheetInspector)),
    );
    const previewImg = collectElements(sheetTree, (el) => el.type === 'img')[0]!;
    expect(previewImg).toBeDefined();
    expect(previewImg.props.onError).toBeTypeOf('function');
  });

  it('disables autoPlay and loop on custom videos in SettingsBackgroundSheet and DynamicBackdrop under prefers-reduced-motion: reduce', () => {
    const videoPrefs = makePrefs({
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'video',
        mediaExternalUrl: 'https://example.invalid/clip.mp4',
      },
    });

    stubReducedMotion(true);
    const reducedSheetHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(SettingsBackgroundSheet, {
          open: true,
          inline: true,
          resolvedTheme: 'dark',
          onClose: () => {},
          prefs: videoPrefs,
          updateUiPrefs: () => {},
          customMediaObjectUrl: '',
          setCustomMediaObjectUrl: () => {},
          onToast: () => {},
        }),
      ),
    );
    const reducedBackdropHtml = renderToStaticMarkup(
      createElement(DynamicBackdrop, { prefs: videoPrefs, customMediaObjectUrl: '' }),
    );

    expect(reducedSheetHtml).toContain('<video');
    expect(reducedSheetHtml).not.toMatch(/\bautoplay\b/i);
    expect(reducedSheetHtml).not.toMatch(/\bloop\b/i);
    expect(reducedBackdropHtml).toContain('<video');
    expect(reducedBackdropHtml).not.toMatch(/\bautoplay\b/i);
    expect(reducedBackdropHtml).not.toMatch(/\bloop\b/i);
    expect(reducedBackdropHtml).toContain('speed-paused');

    stubReducedMotion(false);
    const normalSheetHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'zh', setLocale: () => {} },
        createElement(SettingsBackgroundSheet, {
          open: true,
          inline: true,
          resolvedTheme: 'dark',
          onClose: () => {},
          prefs: videoPrefs,
          updateUiPrefs: () => {},
          customMediaObjectUrl: '',
          setCustomMediaObjectUrl: () => {},
          onToast: () => {},
        }),
      ),
    );
    const normalBackdropHtml = renderToStaticMarkup(
      createElement(DynamicBackdrop, { prefs: videoPrefs, customMediaObjectUrl: '' }),
    );

    expect(normalSheetHtml).toContain('autoPlay=""');
    expect(normalSheetHtml).toContain('loop=""');
    expect(normalBackdropHtml).toContain('autoPlay=""');
    expect(normalBackdropHtml).toContain('loop=""');
  });

  it('wires onError on DynamicBackdrop custom image and video elements', () => {
    const RawBackdrop = (DynamicBackdrop as unknown as { type: (props: Record<string, unknown>) => ReactNode }).type;
    for (const mediaKind of ['image', 'video'] as const) {
      let backdropTree: ReactNode = null;
      const prefs = makePrefs({
        background: {
          ...DEFAULT_UI_PREFS.background,
          mode: 'media',
          mediaKind,
          mediaExternalUrl: mediaKind === 'video' ? 'https://example.invalid/a.mp4' : 'https://example.invalid/a.png',
        },
      });
      function BackdropInspector() {
        backdropTree = RawBackdrop({ prefs, customMediaObjectUrl: '' });
        return null;
      }
      renderToStaticMarkup(createElement(BackdropInspector));
      const mediaEl = collectElements(backdropTree, (el) => el.type === (mediaKind === 'video' ? 'video' : 'img'))[0]!;
      expect(mediaEl).toBeDefined();
      expect(mediaEl.props.onError).toBeTypeOf('function');
    }
  });
});

describe('SettingsAppearanceSection Pure Black backdrop conflict toasts', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function invokePureBlackToggle(opts: {
    locale: 'zh' | 'en';
    themeMode: 'light' | 'dark';
    bgMode: OsmatUiPreferences['background']['mode'];
    nextOn: boolean;
  }) {
    let currentPrefs = makePrefs({
      pureBlack: !opts.nextOn,
      background: { ...DEFAULT_UI_PREFS.background, mode: opts.bgMode },
    });
    const toasts: string[] = [];
    vi.stubGlobal('document', {
      documentElement: { dataset: { theme: opts.themeMode } },
    });

    let tree: ReactNode = null;
    function Inspector() {
      tree = SettingsAppearanceSection({
        themeMode: opts.themeMode,
        onThemeModeChange: () => {},
        prefs: currentPrefs,
        updateUiPrefs: (updater) => {
          currentPrefs = updater(currentPrefs);
        },
        customMediaObjectUrl: '',
        setCustomMediaObjectUrl: () => {},
        onToast: (msg) => { toasts.push(msg); },
      });
      return null;
    }

    renderToStaticMarkup(
      createElement(I18nProvider, { locale: opts.locale, setLocale: () => {} }, createElement(Inspector)),
    );

    const switchRows = collectElements(
      tree,
      (el) => typeof el.props.onChange === 'function' && typeof el.props.checked === 'boolean',
    );
    expect(switchRows).toHaveLength(1);
    (switchRows[0]!.props.onChange as (on: boolean) => void)(opts.nextOn);
    return { currentPrefs, toasts };
  }

  it('emits backdrop-conflict toast in Dark Mode when background.mode !== none without mutating backdrop', () => {
    const enRes = invokePureBlackToggle({ locale: 'en', themeMode: 'dark', bgMode: 'preset', nextOn: true });
    expect(enRes.currentPrefs.pureBlack).toBe(true);
    expect(enRes.currentPrefs.background.mode).toBe('preset');
    expect(enRes.toasts).toEqual(['Enabled — takes effect after switching Background to Solid']);

    const zhRes = invokePureBlackToggle({ locale: 'zh', themeMode: 'dark', bgMode: 'default', nextOn: true });
    expect(zhRes.currentPrefs.pureBlack).toBe(true);
    expect(zhRes.currentPrefs.background.mode).toBe('default');
    expect(zhRes.toasts).toEqual(['已开启，将背景切换为纯色后生效']);
  });

  it('emits combined toast in Light Mode when background.mode !== none without mutating backdrop', () => {
    const enRes = invokePureBlackToggle({ locale: 'en', themeMode: 'light', bgMode: 'preset', nextOn: true });
    expect(enRes.currentPrefs.pureBlack).toBe(true);
    expect(enRes.currentPrefs.background.mode).toBe('preset');
    expect(enRes.toasts).toEqual(['Enabled — takes effect in Dark Mode with a Solid background']);

    const zhRes = invokePureBlackToggle({ locale: 'zh', themeMode: 'light', bgMode: 'media', nextOn: true });
    expect(zhRes.currentPrefs.pureBlack).toBe(true);
    expect(zhRes.currentPrefs.background.mode).toBe('media');
    expect(zhRes.toasts).toEqual(['已开启，切换深色模式并将背景设为纯色后生效']);
  });

  it('emits dark-mode toast in Light Mode with Solid background and stays silent in Dark Mode with Solid or toggle-off', () => {
    const lightSolid = invokePureBlackToggle({ locale: 'en', themeMode: 'light', bgMode: 'none', nextOn: true });
    expect(lightSolid.currentPrefs.pureBlack).toBe(true);
    expect(lightSolid.toasts).toEqual(['Enabled — takes effect in Dark Mode']);

    const darkSolid = invokePureBlackToggle({ locale: 'en', themeMode: 'dark', bgMode: 'none', nextOn: true });
    expect(darkSolid.currentPrefs.pureBlack).toBe(true);
    expect(darkSolid.toasts).toEqual([]);

    const turnOff = invokePureBlackToggle({ locale: 'zh', themeMode: 'light', bgMode: 'preset', nextOn: false });
    expect(turnOff.currentPrefs.pureBlack).toBe(false);
    expect(turnOff.currentPrefs.background.mode).toBe('preset');
    expect(turnOff.toasts).toEqual([]);
  });
});

describe('applyUiPrefsToDom runtime media backdrop synchronization', () => {
  afterEach(() => {
    setRuntimeBackdropMediaUnavailable(false);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function stubDomRoot(theme: 'light' | 'dark' = 'dark') {
    const dataset: Record<string, string> = { theme };
    const styleProps = new Map<string, string>();
    vi.stubGlobal('document', {
      documentElement: {
        lang: 'zh-CN',
        dataset,
        style: {
          setProperty: (k: string, v: string) => {
            styleProps.set(k, v);
          },
        },
      },
    });
    return { dataset, styleProps };
  }

  it('sets hasBackdrop=false, backdropKind=none, and honors pureBlack when mode=media has no valid source', () => {
    const { dataset } = stubDomRoot('dark');
    const prefs = makePrefs({
      pureBlack: true,
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        hasStoredBlob: false,
        mediaExternalUrl: '',
      },
    });

    applyUiPrefsToDom(prefs);
    expect(dataset.hasBackdrop).toBe('false');
    expect(dataset.backdropKind).toBe('none');
    expect(dataset.pureBlack).toBe('true');

    applyUiPrefsToDom({ ...prefs, pureBlack: false });
    expect(dataset.hasBackdrop).toBe('false');
    expect(dataset.backdropKind).toBe('none');
    expect(dataset.pureBlack).toBe('false');
  });

  it('syncs runtime media failure into root DOM flags and recovers when media becomes available again', () => {
    const { dataset } = stubDomRoot('dark');
    const prefs = makePrefs({
      pureBlack: true,
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        hasStoredBlob: false,
        mediaExternalUrl: 'http://127.0.0.1:1/broken-backdrop.png',
      },
    });

    applyUiPrefsToDom(prefs);
    expect(dataset.hasBackdrop).toBe('true');
    expect(dataset.backdropKind).toBe('media');
    expect(dataset.pureBlack).toBe('false');

    // Runtime onError reported by DynamicBackdrop
    setRuntimeBackdropMediaUnavailable(true, prefs);
    expect(dataset.hasBackdrop).toBe('false');
    expect(dataset.backdropKind).toBe('none');
    expect(dataset.pureBlack).toBe('true');

    // Subsequent applyUiPrefsToDom calls keep failed state intact
    applyUiPrefsToDom(prefs);
    expect(dataset.hasBackdrop).toBe('false');
    expect(dataset.backdropKind).toBe('none');
    expect(dataset.pureBlack).toBe('true');

    // Recovery when media becomes available again
    setRuntimeBackdropMediaUnavailable(false, prefs);
    expect(dataset.hasBackdrop).toBe('true');
    expect(dataset.backdropKind).toBe('media');
    expect(dataset.pureBlack).toBe('false');
  });
});

describe('probeCustomMediaLoadable and SettingsBackgroundSheet pre-apply validation', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('probes image loadability across onload, onerror, and bounded timeout', async () => {
    let latestImg: { onload: (() => void) | null; onerror: (() => void) | null; src: string } | null = null;
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = '';
      constructor() {
        latestImg = this;
      }
      get src() { return this._src; }
      set src(v: string) { this._src = v; }
    }
    vi.stubGlobal('Image', FakeImage);

    const okPromise = probeCustomMediaLoadable('https://example.com/ok.png', 'image', 500);
    latestImg!.onload?.();
    await expect(okPromise).resolves.toBe(true);

    const errPromise = probeCustomMediaLoadable('http://127.0.0.1:1/broken.png', 'image', 500);
    latestImg!.onerror?.();
    await expect(errPromise).resolves.toBe(false);

    vi.useFakeTimers();
    const timeoutPromise = probeCustomMediaLoadable('https://example.com/slow.png', 'image', 200);
    vi.advanceTimersByTime(200);
    await expect(timeoutPromise).resolves.toBe(false);
    expect(latestImg!.src).toBe('');
  });

  it('probes video loadability via HTMLVideoElement metadata and error events', async () => {
    const createdVideos: Array<{
      preload: string;
      muted: boolean;
      playsInline: boolean;
      src: string;
      onloadedmetadata: (() => void) | null;
      onerror: (() => void) | null;
      load: ReturnType<typeof vi.fn>;
      removeAttribute: ReturnType<typeof vi.fn>;
    }> = [];
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        expect(tag).toBe('video');
        const vid = {
          preload: '',
          muted: false,
          playsInline: false,
          src: '',
          onloadedmetadata: null as (() => void) | null,
          onloadeddata: null as (() => void) | null,
          oncanplay: null as (() => void) | null,
          onerror: null as (() => void) | null,
          load: vi.fn(),
          removeAttribute: vi.fn(),
        };
        createdVideos.push(vid);
        return vid;
      },
    });

    const okPromise = probeCustomMediaLoadable('https://example.com/clip.mp4', 'video', 500);
    createdVideos[0]!.onloadedmetadata?.();
    await expect(okPromise).resolves.toBe(true);

    const errPromise = probeCustomMediaLoadable('http://127.0.0.1:1/broken.mp4', 'video', 500);
    createdVideos[1]!.onerror?.();
    await expect(errPromise).resolves.toBe(false);
  });

  it.each([
    ['https://example.com/clip.MP4#t=5', 'video'],
    ['https://example.com/poster.jpg?source=movie.mp4', 'img'],
  ])('uses the path to select the probe, preview, and backdrop for %s', async (mediaExternalUrl, tag) => {
    const prefs = makePrefs({ background: { ...DEFAULT_UI_PREFS.background, mode: 'media', mediaExternalUrl } });
    const probe = vi.spyOn(await import('../src/state/uiPrefsAppearance'), 'probeCustomMediaLoadable').mockResolvedValue(false);
    let sheet: ReactNode = null;
    function Inspector() {
      sheet = SettingsBackgroundSheet({
        open: true, inline: true, prefs, customMediaObjectUrl: '', onClose: vi.fn(),
        updateUiPrefs: vi.fn(), setCustomMediaObjectUrl: vi.fn(), onToast: vi.fn(),
      });
      return createElement(DynamicBackdrop, { prefs, customMediaObjectUrl: '' });
    }
    const html = renderToStaticMarkup(createElement(Inspector));
    const input = collectElements(sheet, (el) => el.props.type === 'url')[0]!;
    (input.props.onKeyDown as (e: unknown) => void)({ key: 'Enter', preventDefault: vi.fn() });
    expect(probe).toHaveBeenCalledWith(mediaExternalUrl, tag === 'img' ? 'image' : 'video');
    expect(collectElements(sheet, (el) => el.type === tag)[0]?.props.src).toBe(mediaExternalUrl);
    expect(html).toContain(`<${tag} class="osmat-backdrop-media" src="${mediaExternalUrl}"`);
  });

  it('submits URL on Enter (respecting IME composition) and rejects unreachable URL without overwriting backdrop', async () => {
    const probedUrls: string[] = [];
    let shouldSucceed = false;
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(v: string) {
        if (!v) return;
        probedUrls.push(v);
        queueMicrotask(() => {
          if (shouldSucceed) this.onload?.();
          else this.onerror?.();
        });
      }
    }
    vi.stubGlobal('Image', FakeImage);

    const priorPrefs = makePrefs({
      background: {
        ...DEFAULT_UI_PREFS.background,
        mode: 'media',
        mediaKind: 'image',
        mediaExternalUrl: 'http://127.0.0.1:1/broken-backdrop.png',
      },
    });
    const toasts: string[] = [];
    const updateUiPrefs = vi.fn();

    let sheetTree: ReactNode = null;
    function Inspector() {
      sheetTree = SettingsBackgroundSheet({
        open: true,
        inline: true,
        resolvedTheme: 'dark',
        onClose: () => {},
        prefs: priorPrefs,
        updateUiPrefs,
        customMediaObjectUrl: '',
        setCustomMediaObjectUrl: () => {},
        onToast: (msg) => { toasts.push(msg); },
      });
      return null;
    }

    renderToStaticMarkup(
      createElement(I18nProvider, { locale: 'en', setLocale: () => {} }, createElement(Inspector)),
    );

    const urlInput = collectElements(sheetTree, (el) => el.type === 'input' && el.props.type === 'url')[0]!;
    expect(urlInput).toBeDefined();
    expect(urlInput.props.onKeyDown).toBeTypeOf('function');

    // IME composing Enter must be ignored
    const imeEvt = { key: 'Enter', keyCode: 229, nativeEvent: { isComposing: true }, preventDefault: vi.fn() };
    (urlInput.props.onKeyDown as (e: unknown) => void)(imeEvt);
    expect(imeEvt.preventDefault).not.toHaveBeenCalled();
    expect(probedUrls).toHaveLength(0);

    // Real Enter triggers probe and rejects unreachable URL without calling updateUiPrefs
    const enterEvt = { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false }, preventDefault: vi.fn() };
    (urlInput.props.onKeyDown as (e: unknown) => void)(enterEvt);
    expect(enterEvt.preventDefault).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 10));

    expect(probedUrls).toEqual(['http://127.0.0.1:1/broken-backdrop.png']);
    expect(updateUiPrefs).not.toHaveBeenCalled();
    expect(toasts).toEqual(['Failed to load media URL. Check the link and try again.']);

    // When probe succeeds, updateUiPrefs persists and emits success toast
    shouldSucceed = true;
    toasts.length = 0;
    const okEnterEvt = { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false }, preventDefault: vi.fn() };
    (urlInput.props.onKeyDown as (e: unknown) => void)(okEnterEvt);
    await new Promise((r) => setTimeout(r, 10));

    expect(updateUiPrefs).toHaveBeenCalledTimes(1);
    expect(toasts).toEqual(['Background URL applied']);
  });
});

describe('SettingsBackgroundSheet stage controls and <=520px responsive contract', () => {
  const renderStage = (mode: OsmatUiPreferences['background']['mode']) =>
    renderToStaticMarkup(
      createElement(
        I18nProvider,
        { locale: 'en', setLocale: () => {} },
        createElement(SettingsBackgroundSheet, {
          open: true,
          inline: true,
          resolvedTheme: 'dark',
          onClose: () => {},
          prefs: makePrefs({ background: { ...DEFAULT_UI_PREFS.background, mode } }),
          updateUiPrefs: () => {},
          customMediaObjectUrl: '',
          setCustomMediaObjectUrl: () => {},
          onToast: () => {},
        }),
      ),
    );

  it('renders preset and DIY controls inside .bg-source-stage and .bg-source-meta-row, and centers short modes', () => {
    const presetHtml = renderStage('preset');
    expect(presetHtml).toContain('class="bg-source-stage"');
    expect(presetHtml).toContain('class="bg-source-panel-stack"');
    expect(presetHtml.match(/class="bg-preset-card/g)).toHaveLength(6);
    expect(presetHtml).toContain('class="bg-source-meta-row"');
    expect(presetHtml).toContain('aria-label="Motion Speed"');
    expect(presetHtml).toContain('aria-label="Glow Saturation"');

    const diyHtml = renderStage('diy');
    expect(diyHtml).toContain('class="bg-source-stage"');
    expect(diyHtml).toContain('class="diy-color-grid"');
    expect(diyHtml.match(/class="diy-color-picker"/g)).toHaveLength(3);
    expect(diyHtml).toContain('class="bg-source-meta-row"');
    expect(diyHtml).toContain('aria-label="Motion Speed"');
    expect(diyHtml).toContain('aria-label="Glow Saturation"');

    for (const shortMode of ['none', 'default', 'media'] as const) {
      const html = renderStage(shortMode);
      expect(html).toContain('class="bg-source-stage"');
      expect(html).toContain('class="bg-source-centered"');
    }
  });

  it('keeps desktop .bg-source-stage locked at 168px and relaxes height/overflow inside @media (max-width: 520px)', () => {
    const css = readFileSync(new URL('../src/styles/settings-page.css', import.meta.url), 'utf8');
    const baseStage = css.match(/\.bg-source-stage\s*\{([^}]*)\}/);
    expect(baseStage?.[1]).toMatch(/\bheight:\s*168px\b/);
    expect(baseStage?.[1]).toMatch(/\bmin-height:\s*168px\b/);
    expect(baseStage?.[1]).toMatch(/\bmax-height:\s*168px\b/);
    expect(baseStage?.[1]).toMatch(/\boverflow-y:\s*auto\b/);
    expect(css).toMatch(/\.bg-source-stage\s*>\s*\*\s*\{[^}]*\bmargin-block:\s*auto\b/);

    const mobileBlock = css.match(/@media\s*\(max-width:\s*520px\)\s*\{([\s\S]*?)\n\}/);
    expect(mobileBlock).not.toBeNull();
    const mobileStage = mobileBlock![1].match(/\.bg-source-stage\s*\{([^}]*)\}/);
    expect(mobileStage).not.toBeNull();
    expect(mobileStage![1]).toMatch(/\bheight:\s*auto\b/);
    expect(mobileStage![1]).toMatch(/\bmax-height:\s*none\b/);
    expect(mobileStage![1]).toMatch(/\boverflow-y:\s*visible\b/);
    expect(mobileStage![1]).not.toMatch(/!important/i);
    expect(mobileBlock![1]).toMatch(/\.bg-source-meta-row\s*\{[^}]*\bgrid-template-columns:\s*1fr\b/);
  });
});

