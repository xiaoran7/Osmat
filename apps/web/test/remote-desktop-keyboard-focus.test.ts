/**
 * Remote Desktop Canvas Keyboard Focus Exit & WCAG 2.2 SC 2.1.2 Regression Tests
 * (`remote-desktop-keyboard-focus.test.ts`).
 * Covers `Ctrl+Alt+Esc` focus-release matching, continued remote forwarding of Tab/Alt+Tab/Escape,
 * `aria-describedby` bilingual focus-visible exit guidance, and always-enabled Topbar Close target.
 * Author: Tanner
 */
import { createElement, createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RemoteDesktopCanvasSurface, type RemoteDesktopSurfaceHandle } from '../src/components/RemoteDesktopCanvasSurface';
import { RemoteDesktopTopbar } from '../src/components/RemoteDesktopStageChrome';
import {
  buildCanvasKeyInputPayload,
  isCanvasFocusReleaseShortcut,
  type CanvasKeyEventLike,
} from '../src/lib/remoteDesktopInput';

function makeKeyEvent(overrides: Partial<CanvasKeyEventLike> = {}): CanvasKeyEventLike {
  return {
    key: 'Escape',
    code: 'Escape',
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    isComposing: false,
    ...overrides,
  };
}

describe('Remote desktop canvas focus-release shortcut (WCAG 2.2 SC 2.1.2)', () => {
  it('matches only exact Ctrl+Alt+Escape outside IME composition', () => {
    expect(isCanvasFocusReleaseShortcut(makeKeyEvent({ ctrlKey: true, altKey: true }))).toBe(true);
    expect(isCanvasFocusReleaseShortcut(makeKeyEvent({ ctrlKey: true, altKey: true, isComposing: undefined }))).toBe(true);

    // Reject missing modifiers, extra modifiers, IME composition, and other keys
    expect(isCanvasFocusReleaseShortcut(makeKeyEvent())).toBe(false);
    expect(isCanvasFocusReleaseShortcut(makeKeyEvent({ ctrlKey: true }))).toBe(false);
    expect(isCanvasFocusReleaseShortcut(makeKeyEvent({ altKey: true }))).toBe(false);
    expect(isCanvasFocusReleaseShortcut(makeKeyEvent({ shiftKey: true }))).toBe(false);
    expect(isCanvasFocusReleaseShortcut(makeKeyEvent({ ctrlKey: true, altKey: true, shiftKey: true }))).toBe(false);
    expect(isCanvasFocusReleaseShortcut(makeKeyEvent({ ctrlKey: true, altKey: true, metaKey: true }))).toBe(false);
    expect(isCanvasFocusReleaseShortcut(makeKeyEvent({ ctrlKey: true, altKey: true, isComposing: true }))).toBe(false);
    expect(isCanvasFocusReleaseShortcut(makeKeyEvent({ key: 'Tab', code: 'Tab', ctrlKey: true, altKey: true }))).toBe(false);
  });

  it('preserves remote forwarding for Tab, Shift+Tab, Alt+Tab, and plain Escape', () => {
    expect(buildCanvasKeyInputPayload(makeKeyEvent({ key: 'Tab', code: 'Tab' }))).toEqual({
      kind: 'key',
      key: 'Tab',
      code: 'Tab',
      state: 'press',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
    expect(buildCanvasKeyInputPayload(makeKeyEvent({ key: 'Tab', code: 'Tab', shiftKey: true }))).toEqual({
      kind: 'key',
      key: 'Tab',
      code: 'Tab',
      state: 'press',
      ctrl: false,
      alt: false,
      shift: true,
      meta: false,
    });
    expect(buildCanvasKeyInputPayload(makeKeyEvent({ key: 'Tab', code: 'Tab', altKey: true }))).toEqual({
      kind: 'key',
      key: 'Tab',
      code: 'Tab',
      state: 'press',
      ctrl: false,
      alt: true,
      shift: false,
      meta: false,
    });
    expect(buildCanvasKeyInputPayload(makeKeyEvent())).toEqual({
      kind: 'key',
      key: 'Escape',
      code: 'Escape',
      state: 'press',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
  });

  it('binds canvas aria-describedby to a bilingual .rd-focus-hint element', () => {
    const renderSurface = (isEn: boolean) =>
      renderToStaticMarkup(
        createElement(RemoteDesktopCanvasSurface, {
          canvasRef: createRef<HTMLCanvasElement | null>(),
          surfaceControlRef: createRef<RemoteDesktopSurfaceHandle | null>(),
          gestureMode: 'direct',
          isEn,
          onSendInput: () => {},
          onReleaseFocus: () => {},
        }),
      );

    const enHtml = renderSurface(true);
    const enDescribedBy = enHtml.match(/<canvas[^>]*aria-describedby="([^"]+)"/)?.[1];
    expect(enDescribedBy).toBeTruthy();
    expect(enHtml).toContain('tabindex="0"');
    expect(enHtml).toContain(`id="${enDescribedBy}" class="rd-focus-hint"`);
    expect(enHtml).toContain('Press Ctrl+Alt+Esc to leave remote desktop');

    const zhHtml = renderSurface(false);
    const zhDescribedBy = zhHtml.match(/<canvas[^>]*aria-describedby="([^"]+)"/)?.[1];
    expect(zhDescribedBy).toBeTruthy();
    expect(zhHtml).toContain(`id="${zhDescribedBy}" class="rd-focus-hint"`);
    expect(zhHtml).toContain('按 Ctrl+Alt+Esc 退出远程桌面焦点');
  });

  it('renders an always-enabled Close button in RemoteDesktopTopbar as the focus-return target', () => {
    for (const isMobile of [false, true]) {
      const html = renderToStaticMarkup(
        createElement(RemoteDesktopTopbar, {
          activeTitle: 'Workstation · Full Desktop',
          linkBadgeText: 'Public · Runner Tunnel · HD · 24ms · 15fps',
          connected: true,
          isMobile,
          quality: 'hd',
          isEn: true,
          onToggleWindows: () => {},
          onFullScreen: () => {},
          onToggleQuality: () => {},
          onSendShortcut: () => {},
          onSyncClipboard: () => {},
          onClose: () => {},
          closeButtonRef: createRef<HTMLButtonElement | null>(),
        }),
      );
      const closeBtn = html.match(/<button[^>]*class="rd-dock-btn is-danger"[^>]*>.*?<\/button>/)?.[0];
      expect(closeBtn).toBeTruthy();
      expect(closeBtn).not.toContain('disabled');
      expect(closeBtn).toContain('Close');
    }
  });
});
