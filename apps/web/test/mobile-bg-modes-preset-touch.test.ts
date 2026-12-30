/**
 * Mobile Background Studio Mode Wrap, Preset ARIA Semantics & Coarse Help Target Tests
 * (`mobile-bg-modes-preset-touch.test.ts`).
 * Covers:
 * 1. `SegmentedControl` opt-in `wrapOnMobile` class toggling (`.is-mobile-wrap` alongside `.is-scrollable`
 *    for 4+ options so >520px compact desktop keeps horizontal scroll fallback), leaving other callers unchanged
 *    and preserving keyboard navigation.
 * 2. `SettingsBackgroundSheet` 5-option BackgroundMode switcher enabling `wrapOnMobile` and
 *    6 `.bg-preset-card` buttons exposing dynamic `aria-pressed` selection state.
 * 3. `remote-modals.css` `@media (max-width: 520px)` wrap rules overriding overflow/flex/min-width and
 *    `.ht-detail-help-trigger` `position: relative` + `@media (pointer: coarse)` `::after` 44px touch-target expansion.
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/messages';
import { SegmentedControl } from '../src/components/Primitives';
import { SettingsBackgroundSheet } from '../src/components/SettingsBackgroundSheet';
import { DEFAULT_UI_PREFS, type BackgroundMode, type OsmatUiPreferences } from '../src/state/uiPreferences';

type AnyEl = ReactElement<Record<string, unknown>>;

const REPO_ROOT = resolve(__dirname, '../../..');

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

describe('SegmentedControl wrapOnMobile & keyboard navigation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const fiveModes = [
    { value: 'none' as const, label: 'Solid' },
    { value: 'default' as const, label: 'Osma' },
    { value: 'preset' as const, label: 'Gradient' },
    { value: 'diy' as const, label: 'DIY Mix' },
    { value: 'media' as const, label: 'Photo / Video' },
  ];

  it('keeps .is-scrollable alongside .is-mobile-wrap for 4+ options when wrapOnMobile is enabled, leaving default callers unchanged', () => {
    const wrappedHtml = renderToStaticMarkup(
      createElement(SegmentedControl<BackgroundMode>, {
        ariaLabel: 'Background',
        options: fiveModes,
        value: 'preset',
        wrapOnMobile: true,
        onChange: () => {},
      }),
    );
    expect(wrappedHtml).toMatch(/class="[^"]*\bht-seg-track\b[^"]*\bis-scrollable\b[^"]*\bis-mobile-wrap\b[^"]*"/);

    const explicitNonScrollHtml = renderToStaticMarkup(
      createElement(SegmentedControl<BackgroundMode>, {
        ariaLabel: 'Explicit Non Scroll',
        options: fiveModes,
        value: 'preset',
        scrollable: false,
        wrapOnMobile: true,
        onChange: () => {},
      }),
    );
    expect(explicitNonScrollHtml).toMatch(/class="[^"]*\bht-seg-track\b[^"]*\bis-mobile-wrap\b[^"]*"/);
    expect(explicitNonScrollHtml).not.toMatch(/class="[^"]*\bis-scrollable\b[^"]*"/);

    const defaultHtml = renderToStaticMarkup(
      createElement(SegmentedControl<BackgroundMode>, {
        ariaLabel: 'Default Five',
        options: fiveModes,
        value: 'preset',
        onChange: () => {},
      }),
    );
    expect(defaultHtml).toMatch(/class="[^"]*\bht-seg-track\b[^"]*\bis-scrollable\b[^"]*"/);
    expect(defaultHtml).not.toMatch(/class="[^"]*\bis-mobile-wrap\b[^"]*"/);
  });

  it('preserves ArrowRight, ArrowLeft, Home, and End keyboard navigation and focus movement with wrapOnMobile', () => {
    let current: BackgroundMode = 'preset';
    const focusedIds: string[] = [];
    vi.stubGlobal('document', {
      getElementById: (id: string) => ({ focus: () => { focusedIds.push(id); } }),
    });

    const renderButtons = () => {
      let tree: ReactNode = null;
      function Inspector() {
        tree = SegmentedControl<BackgroundMode>({
          ariaLabel: 'Background',
          idPrefix: 'bg-mode',
          options: fiveModes,
          value: current,
          wrapOnMobile: true,
          onChange: (next) => {
            current = next;
          },
        });
        return null;
      }
      renderToStaticMarkup(createElement(Inspector));
      return collectElements(tree, (el) => el.type === 'button' && el.props.role === 'radio');
    };

    const dispatchKey = (idx: number, key: string) => {
      const buttons = renderButtons();
      const onKeyDown = buttons[idx]?.props.onKeyDown as
        | ((e: { key: string; preventDefault: () => void }) => void)
        | undefined;
      expect(onKeyDown).toBeTypeOf('function');
      let prevented = false;
      onKeyDown!({ key, preventDefault: () => { prevented = true; } });
      expect(prevented).toBe(true);
    };

    // Start at index 2 ('preset') -> ArrowRight -> 'diy'
    dispatchKey(2, 'ArrowRight');
    expect(current).toBe('diy');
    expect(focusedIds.at(-1)).toBe('bg-mode-seg-diy');

    // End -> 'media'
    dispatchKey(3, 'End');
    expect(current).toBe('media');
    expect(focusedIds.at(-1)).toBe('bg-mode-seg-media');

    // ArrowRight wraps around -> 'none'
    dispatchKey(4, 'ArrowRight');
    expect(current).toBe('none');
    expect(focusedIds.at(-1)).toBe('bg-mode-seg-none');

    // ArrowLeft wraps around -> 'media'
    dispatchKey(0, 'ArrowLeft');
    expect(current).toBe('media');
    expect(focusedIds.at(-1)).toBe('bg-mode-seg-media');

    // Home -> 'none'
    dispatchKey(4, 'Home');
    expect(current).toBe('none');
    expect(focusedIds.at(-1)).toBe('bg-mode-seg-none');
  });
});

describe('SettingsBackgroundSheet preset aria-pressed and mobile wrap wiring', () => {
  it('wires wrapOnMobile to the 5-option mode switcher and exposes aria-pressed on all 6 preset cards', () => {
    let prefs = makePrefs({ background: { ...DEFAULT_UI_PREFS.background, mode: 'preset', preset: 'prism' } });

    const renderSheetHtml = (locale: 'en' | 'zh') =>
      renderToStaticMarkup(
        createElement(
          I18nProvider,
          { locale, setLocale: () => {} },
          createElement(SettingsBackgroundSheet, {
            open: true,
            inline: true,
            resolvedTheme: 'light',
            onClose: () => {},
            prefs,
            updateUiPrefs: (updater) => {
              prefs = updater(prefs);
            },
            customMediaObjectUrl: '',
            setCustomMediaObjectUrl: () => {},
            onToast: () => {},
          }),
        ),
      );

    const html = renderSheetHtml('en');
    // 5-option background mode track keeps .is-scrollable (>520px fallback) alongside .is-mobile-wrap
    const tracks = [...html.matchAll(/<div[^>]*role="radiogroup"[^>]*>/g)].map((m) => m[0]);
    const wrappedTracks = tracks.filter((tag) => tag.includes('is-mobile-wrap'));
    expect(wrappedTracks).toHaveLength(1);
    expect(wrappedTracks[0]).toContain('is-scrollable');

    // All 6 gradient preset cards expose aria-pressed with exactly 1 true and 5 false
    const presetButtons = [...html.matchAll(/<button[^>]*class="bg-preset-card[^"]*"[^>]*>/g)].map((m) => m[0]);
    expect(presetButtons).toHaveLength(6);
    const pressed = presetButtons.filter((tag) => tag.includes('aria-pressed="true"'));
    const unpressed = presetButtons.filter((tag) => tag.includes('aria-pressed="false"'));
    expect(pressed).toHaveLength(1);
    expect(pressed[0]).toContain('bg-preset-card active');
    expect(unpressed).toHaveLength(5);

    // Switching preset updates aria-pressed to the newly active card
    prefs = makePrefs({ background: { ...DEFAULT_UI_PREFS.background, mode: 'preset', preset: 'emerald' } });
    const updatedHtml = renderSheetHtml('zh');
    const updatedButtons = [...updatedHtml.matchAll(/<button[^>]*class="bg-preset-card[^"]*"[^>]*>/g)].map(
      (m) => m[0],
    );
    expect(updatedButtons).toHaveLength(6);
    const updatedPressed = updatedButtons.filter((tag) => tag.includes('aria-pressed="true"'));
    expect(updatedPressed).toHaveLength(1);
    expect(updatedPressed[0]).toContain('bg-preset-card active');
    expect(updatedButtons.filter((tag) => tag.includes('aria-pressed="false"'))).toHaveLength(5);
  });
});

describe('remote-modals.css mobile wrap and coarse-pointer help trigger rules', () => {
  it('defines <=520px mobile wrap rules and 44px coarse-pointer ::after expansion without !important', () => {
    const css = readFileSync(resolve(REPO_ROOT, 'apps/web/src/styles/remote-modals.css'), 'utf8');

    // .ht-detail-help-trigger has position: relative and coarse-pointer ::after sized by --osmat-target-coarse
    const triggerMatch = css.match(/\.ht-detail-help-trigger\s*\{[^}]*\}/s);
    expect(triggerMatch).not.toBeNull();
    expect(triggerMatch![0]).toContain('position: relative;');

    const coarseHelpMatch = css.match(
      /@media\s*\(pointer:\s*coarse\)\s*\{\s*\.ht-detail-help-trigger::after\s*\{[^}]*\}\s*\}/s,
    );
    expect(coarseHelpMatch).not.toBeNull();
    expect(coarseHelpMatch![0]).toContain('content: ""');
    expect(coarseHelpMatch![0]).toContain('position: absolute');
    expect(coarseHelpMatch![0]).toContain('width: var(--osmat-target-coarse)');
    expect(coarseHelpMatch![0]).toContain('height: var(--osmat-target-coarse)');
    expect(coarseHelpMatch![0]).not.toContain('!important');

    // @media (max-width: 520px) overrides .is-scrollable overflow/flex/min-width to wrap cleanly
    const wrapMediaMatch = css.match(
      /@media\s*\(max-width:\s*520px\)\s*\{[\s\S]*?\.ht-seg-track\.is-mobile-wrap\s*\{[^}]*\}[\s\S]*?\.ht-seg-track\.is-mobile-wrap\s+\.ht-seg-btn\s*\{[^}]*\}[\s\S]*?\}/,
    );
    expect(wrapMediaMatch).not.toBeNull();
    expect(wrapMediaMatch![0]).toContain('flex-wrap: wrap;');
    expect(wrapMediaMatch![0]).toContain('overflow: visible;');
    expect(wrapMediaMatch![0]).toContain('scroll-snap-type: none;');
    expect(wrapMediaMatch![0]).toContain('overscroll-behavior-x: auto;');
    expect(wrapMediaMatch![0]).toContain('border-radius: 16px;');
    expect(wrapMediaMatch![0]).toContain('flex: 1 0 auto;');
    expect(wrapMediaMatch![0]).toContain('min-width: 0;');
    expect(wrapMediaMatch![0]).toContain('min-height: 36px;');
    expect(wrapMediaMatch![0]).toContain('border-radius: 12px;');
    expect(wrapMediaMatch![0]).toContain('scroll-snap-align: none;');
    expect(wrapMediaMatch![0]).not.toContain('!important');
  });
});
