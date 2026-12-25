/**
 * Regression tests for native <dialog> Escape precedence over overlay back handlers
 * and Platform Gateway text wrapping rules (`dialog-escape-and-gateway-wrap.test.ts`).
 * Author: Tanner
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  NATIVE_OPEN_DIALOG_SELECTOR,
  handleGlobalEscapePrecheck,
  type EscapeKeyEventLike,
  type ModalShortcutDocLike,
} from '../src/utils/globalShortcutGuard';

function makeEscapeEvent(overrides: Partial<EscapeKeyEventLike> = {}): EscapeKeyEventLike & { preventDefault: ReturnType<typeof vi.fn> } {
  return {
    defaultPrevented: false,
    isComposing: false,
    preventDefault: vi.fn(),
    ...overrides,
  };
}

function makeDoc(hasOpenDialog: boolean): ModalShortcutDocLike {
  const fakeDialog = {} as Element;
  return {
    querySelector(selector: string): Element | null {
      return selector === NATIVE_OPEN_DIALOG_SELECTOR && hasOpenDialog ? fakeDialog : null;
    },
  };
}

function parseCssRuleDeclarations(css: string, targetSelector: string): Map<string, string> {
  const decls = new Map<string, string>();
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let cursor = 0;
  while (cursor < stripped.length) {
    const openIdx = stripped.indexOf('{', cursor);
    if (openIdx < 0) break;
    const selectorText = stripped.slice(cursor, openIdx).trim();
    let depth = 1;
    let i = openIdx + 1;
    while (i < stripped.length && depth > 0) {
      if (stripped[i] === '{') depth += 1;
      else if (stripped[i] === '}') depth -= 1;
      i += 1;
    }
    const body = stripped.slice(openIdx + 1, i - 1);
    const selectors = selectorText.split(',').map((s) => s.trim());
    if (selectors.includes(targetSelector)) {
      for (const part of body.split(';')) {
        const colonIdx = part.indexOf(':');
        if (colonIdx < 0) continue;
        const prop = part.slice(0, colonIdx).trim().toLowerCase();
        const val = part.slice(colonIdx + 1).trim().toLowerCase();
        if (prop) decls.set(prop, val);
      }
    }
    cursor = i;
  }
  return decls;
}

describe('Global Escape precheck with open native <dialog>', () => {
  it('defers Escape to an open native dialog without invoking consumeTopOverlayBack or preventDefault', () => {
    const event = makeEscapeEvent();
    const consumeTopOverlayBack = vi.fn(() => true);

    const handled = handleGlobalEscapePrecheck(event, consumeTopOverlayBack, makeDoc(true));

    expect(handled).toBe(true);
    expect(consumeTopOverlayBack).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it('consumes top overlay back handler and prevents default when no native dialog is open', () => {
    const event = makeEscapeEvent();
    const consumeTopOverlayBack = vi.fn(() => true);

    const handled = handleGlobalEscapePrecheck(event, consumeTopOverlayBack, makeDoc(false));

    expect(handled).toBe(true);
    expect(consumeTopOverlayBack).toHaveBeenCalledTimes(1);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
  });

  it('falls through when no dialog is open and no overlay back handler is registered', () => {
    const event = makeEscapeEvent();
    const consumeTopOverlayBack = vi.fn(() => false);

    const handled = handleGlobalEscapePrecheck(event, consumeTopOverlayBack, makeDoc(false));

    expect(handled).toBe(false);
    expect(consumeTopOverlayBack).toHaveBeenCalledTimes(1);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it('ignores already prevented or IME composing Escape events', () => {
    const consumeTopOverlayBack = vi.fn(() => true);

    const preventedEvent = makeEscapeEvent({ defaultPrevented: true });
    expect(handleGlobalEscapePrecheck(preventedEvent, consumeTopOverlayBack, makeDoc(false))).toBe(true);

    const composingEvent = makeEscapeEvent({ isComposing: true });
    expect(handleGlobalEscapePrecheck(composingEvent, consumeTopOverlayBack, makeDoc(false))).toBe(true);

    expect(consumeTopOverlayBack).not.toHaveBeenCalled();
    expect(preventedEvent.preventDefault).not.toHaveBeenCalled();
    expect(composingEvent.preventDefault).not.toHaveBeenCalled();
  });
});

describe('Platform Gateway CSS text wrapping rules', () => {
  const cssPath = resolve(process.cwd(), 'apps/web/src/styles/platform-gateway.css');
  const css = readFileSync(cssPath, 'utf8');

  it('wraps long emails inside .osmat-auth-sub without overflowing .osmat-auth-card', () => {
    const decls = parseCssRuleDeclarations(css, '.osmat-auth-sub');
    expect(decls.get('max-width')).toBe('100%');
    expect(decls.get('overflow-wrap')).toBe('anywhere');
  });

  it('wraps long audit action identifiers and keeps timestamps unclipped on narrow viewports', () => {
    const monoDecls = parseCssRuleDeclarations(css, '.platform-audit-row .mono');
    expect(monoDecls.get('min-width')).toBe('0');
    expect(monoDecls.get('overflow-wrap')).toBe('anywhere');

    const timeDecls = parseCssRuleDeclarations(css, '.platform-audit-time');
    expect(timeDecls.get('flex-shrink')).toBe('0');
    expect(timeDecls.get('white-space')).toBe('nowrap');
  });
});
