/**
 * Remote Desktop Canvas Key Input Filtering & Handler Tests (`remote-desktop-input.test.ts`).
 * Covers IME (`Process` / `keyCode: 229`), `Dead`, `AltGraph`, runner allowlist enforcement,
 * `Ctrl+Alt+Esc` focus release guard, and `RemoteDesktopCanvasSurface` `onKeyDown` behavior.
 * Author: Tanner
 */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunnerDesktopInputPayload } from '../src/lib/remoteDesktopClient';
import {
  buildCanvasKeyInputPayload,
  isCanvasFocusReleaseShortcut,
  type CanvasKeyEventLike,
} from '../src/lib/remoteDesktopInput';

function makeKeyEvent(overrides: Partial<CanvasKeyEventLike> = {}): CanvasKeyEventLike {
  return {
    key: 'a',
    code: 'KeyA',
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    isComposing: false,
    ...overrides,
  };
}

interface SyntheticKeyEvent {
  key: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  nativeEvent: { isComposing: boolean; keyCode?: number };
  preventDefault: ReturnType<typeof vi.fn>;
  stopPropagation: ReturnType<typeof vi.fn>;
}

function makeSyntheticKeyEvent(
  overrides: Partial<Omit<SyntheticKeyEvent, 'nativeEvent' | 'preventDefault' | 'stopPropagation'>> & {
    isComposing?: boolean;
    keyCode?: number;
  } = {},
): SyntheticKeyEvent {
  const { isComposing = false, keyCode, ...rest } = overrides;
  return {
    key: 'a',
    code: 'KeyA',
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ...rest,
    nativeEvent: { isComposing, keyCode },
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
}

async function mountCanvasKeyHarness(options: {
  onSendInput: (input: RunnerDesktopInputPayload) => void;
  onReleaseFocus?: () => void;
}) {
  vi.resetModules();
  const refs: Array<{ current: unknown }> = [];
  const states: Array<{ value: unknown }> = [];
  let refIdx = 0;
  let stateIdx = 0;
  let idIdx = 0;

  vi.doMock('react', async () => {
    const actual = await vi.importActual<typeof import('react')>('react');
    return {
      ...actual,
      useId: () => `:rd-key-${idIdx++}:`,
      useRef: <T,>(init: T) => {
        const idx = refIdx++;
        if (!refs[idx]) refs[idx] = { current: init };
        return refs[idx];
      },
      useState: <T,>(init: T | (() => T)) => {
        const idx = stateIdx++;
        if (!states[idx]) states[idx] = { value: typeof init === 'function' ? (init as () => T)() : init };
        return [
          states[idx]!.value as T,
          (next: T | ((prev: T) => T)) => {
            states[idx]!.value = typeof next === 'function' ? (next as (p: T) => T)(states[idx]!.value as T) : next;
          },
        ] as const;
      },
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useEffect: () => {},
      useImperativeHandle: () => {},
    };
  });

  const { RemoteDesktopCanvasSurface } = await import('../src/components/RemoteDesktopCanvasSurface');
  const canvasRef = { current: { blur: vi.fn() } as unknown as HTMLCanvasElement };
  const surfaceControlRef = { current: null };

  const tree = RemoteDesktopCanvasSurface({
    canvasRef,
    surfaceControlRef,
    gestureMode: 'direct',
    isEn: true,
    onSendInput: options.onSendInput,
    onReleaseFocus: options.onReleaseFocus,
  }) as ReactElement<{ children: ReactElement<Record<string, unknown>>[] }>;

  const canvasEl = (Array.isArray(tree.props.children) ? tree.props.children : [tree.props.children]).find(
    (child) => child && typeof child === 'object' && child.type === 'canvas',
  ) as ReactElement<{ onKeyDown: (e: SyntheticKeyEvent) => void }>;

  return {
    onKeyDown: canvasEl.props.onKeyDown,
    canvasBlur: canvasRef.current.blur as unknown as ReturnType<typeof vi.fn>,
    cleanup: () => {
      vi.doUnmock('react');
    },
  };
}

describe('buildCanvasKeyInputPayload & isCanvasFocusReleaseShortcut', () => {
  it('drops IME Process/keyCode 229, Dead, AltGraph, lock keys, ContextMenu, and modified punctuation', () => {
    const blocked: CanvasKeyEventLike[] = [
      makeKeyEvent({ key: 'Process', code: 'KeyA', keyCode: 229 }),
      makeKeyEvent({ key: 'Process', code: 'KeyA' }),
      makeKeyEvent({ key: 'a', code: 'KeyA', keyCode: 229 }),
      makeKeyEvent({ key: 'Enter', code: 'Enter', keyCode: 229 }),
      makeKeyEvent({ key: 'Dead', code: 'Quote' }),
      makeKeyEvent({ key: 'Dead', code: 'KeyA' }),
      makeKeyEvent({ key: 'AltGraph', code: 'AltRight' }),
      makeKeyEvent({ key: 'CapsLock', code: 'CapsLock' }),
      makeKeyEvent({ key: 'NumLock', code: 'NumLock' }),
      makeKeyEvent({ key: 'ScrollLock', code: 'ScrollLock' }),
      makeKeyEvent({ key: 'ContextMenu', code: 'ContextMenu' }),
      makeKeyEvent({ key: '-', code: 'Minus', ctrlKey: true }),
      makeKeyEvent({ key: '/', code: 'Slash', ctrlKey: true }),
      makeKeyEvent({ key: '=', code: 'Equal', ctrlKey: true }),
      makeKeyEvent({ key: 'F13', code: 'F13' }),
    ];

    for (const ev of blocked) {
      expect(buildCanvasKeyInputPayload(ev)).toBeNull();
    }
  });

  it('guards Ctrl+Alt+Escape focus release against IME keyCode 229 while keeping normal shortcut active', () => {
    expect(
      isCanvasFocusReleaseShortcut(
        makeKeyEvent({ key: 'Escape', code: 'Escape', ctrlKey: true, altKey: true, keyCode: 27 }),
      ),
    ).toBe(true);
    expect(
      isCanvasFocusReleaseShortcut(
        makeKeyEvent({ key: 'Escape', code: 'Escape', ctrlKey: true, altKey: true, keyCode: 229 }),
      ),
    ).toBe(false);
  });

  it('keeps unmodified printable characters including CJK, punctuation, and space as text payloads', () => {
    for (const ch of ['a', 'A', '中', '-', '/', ' ', '!', '0']) {
      expect(buildCanvasKeyInputPayload(makeKeyEvent({ key: ch, code: '' }))).toEqual({
        kind: 'text',
        text: ch,
      });
    }
  });

  it('forwards all runner-supported navigation, function, space, and alphanumeric key shortcuts', () => {
    const namedKeys = [
      'Enter',
      'Backspace',
      'Tab',
      'Escape',
      'Esc',
      'Delete',
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'Home',
      'End',
      'PageUp',
      'PageDown',
      'Space',
    ];
    for (const key of namedKeys) {
      expect(buildCanvasKeyInputPayload(makeKeyEvent({ key, code: key }))).toEqual({
        kind: 'key',
        key,
        code: key,
        state: 'press',
        ctrl: false,
        alt: false,
        shift: false,
        meta: false,
      });
    }

    // Modified Space
    expect(buildCanvasKeyInputPayload(makeKeyEvent({ key: ' ', code: 'Space', ctrlKey: true }))).toMatchObject({
      kind: 'key',
      key: ' ',
      code: 'Space',
      ctrl: true,
    });

    // F1..F12 via key or code
    for (let n = 1; n <= 12; n += 1) {
      expect(buildCanvasKeyInputPayload(makeKeyEvent({ key: `F${n}`, code: `F${n}` }))).toMatchObject({
        kind: 'key',
        key: `F${n}`,
        code: `F${n}`,
      });
    }

    // Alphanumeric shortcuts via KeyA..KeyZ, Digit0..Digit9, and single ASCII alphanumeric key
    expect(buildCanvasKeyInputPayload(makeKeyEvent({ key: 'c', code: 'KeyC', ctrlKey: true }))).toMatchObject({
      kind: 'key',
      key: 'c',
      code: 'KeyC',
      ctrl: true,
    });
    expect(buildCanvasKeyInputPayload(makeKeyEvent({ key: 'ф', code: 'KeyA', ctrlKey: true }))).toMatchObject({
      kind: 'key',
      key: 'ф',
      code: 'KeyA',
      ctrl: true,
    });
    expect(buildCanvasKeyInputPayload(makeKeyEvent({ key: '1', code: 'Digit1', ctrlKey: true }))).toMatchObject({
      kind: 'key',
      key: '1',
      code: 'Digit1',
      ctrl: true,
    });
    expect(buildCanvasKeyInputPayload(makeKeyEvent({ key: 'z', code: '', altKey: true }))).toMatchObject({
      kind: 'key',
      key: 'z',
      code: '',
      alt: true,
    });
  });
});

describe('RemoteDesktopCanvasSurface onKeyDown handler integration', () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  it('does not preventDefault or send input for IME Process(229), Dead, AltGraph, lock keys, ContextMenu, Ctrl+-, and Ctrl+/', async () => {
    const sent: RunnerDesktopInputPayload[] = [];
    const harness = await mountCanvasKeyHarness({ onSendInput: (p) => sent.push(p) });
    cleanup = harness.cleanup;

    const ignoredEvents = [
      makeSyntheticKeyEvent({ key: 'Process', code: 'KeyA', keyCode: 229 }),
      makeSyntheticKeyEvent({ key: 'Dead', code: 'Quote', keyCode: 229 }),
      makeSyntheticKeyEvent({ key: 'AltGraph', code: 'AltRight', keyCode: 18 }),
      makeSyntheticKeyEvent({ key: 'CapsLock', code: 'CapsLock', keyCode: 20 }),
      makeSyntheticKeyEvent({ key: 'NumLock', code: 'NumLock', keyCode: 144 }),
      makeSyntheticKeyEvent({ key: 'ScrollLock', code: 'ScrollLock', keyCode: 145 }),
      makeSyntheticKeyEvent({ key: 'ContextMenu', code: 'ContextMenu', keyCode: 93 }),
      makeSyntheticKeyEvent({ key: '-', code: 'Minus', ctrlKey: true, keyCode: 189 }),
      makeSyntheticKeyEvent({ key: '/', code: 'Slash', ctrlKey: true, keyCode: 191 }),
    ];

    for (const ev of ignoredEvents) {
      harness.onKeyDown(ev);
      expect(ev.preventDefault).not.toHaveBeenCalled();
    }
    expect(sent).toEqual([]);
  });

  it('forwards printable text and supported shortcuts with preventDefault, and guards Ctrl+Alt+Esc against keyCode 229', async () => {
    const sent: RunnerDesktopInputPayload[] = [];
    const onReleaseFocus = vi.fn();
    const harness = await mountCanvasKeyHarness({ onSendInput: (p) => sent.push(p), onReleaseFocus });
    cleanup = harness.cleanup;

    // Printable hyphen & CJK forward as text with preventDefault
    const minusEv = makeSyntheticKeyEvent({ key: '-', code: 'Minus', keyCode: 189 });
    harness.onKeyDown(minusEv);
    expect(minusEv.preventDefault).toHaveBeenCalledTimes(1);

    const cjkEv = makeSyntheticKeyEvent({ key: '你', code: '', keyCode: 0 });
    harness.onKeyDown(cjkEv);
    expect(cjkEv.preventDefault).toHaveBeenCalledTimes(1);

    // Supported shortcut forwards as key with preventDefault
    const f5Ev = makeSyntheticKeyEvent({ key: 'F5', code: 'F5', keyCode: 116 });
    harness.onKeyDown(f5Ev);
    expect(f5Ev.preventDefault).toHaveBeenCalledTimes(1);

    expect(sent).toEqual([
      { kind: 'text', text: '-' },
      { kind: 'text', text: '你' },
      { kind: 'key', key: 'F5', code: 'F5', state: 'press', ctrl: false, alt: false, shift: false, meta: false },
    ]);

    // Ctrl+Alt+Esc with keyCode 229 neither releases focus nor sends input
    const imeEscEv = makeSyntheticKeyEvent({
      key: 'Escape',
      code: 'Escape',
      ctrlKey: true,
      altKey: true,
      keyCode: 229,
    });
    harness.onKeyDown(imeEscEv);
    expect(onReleaseFocus).not.toHaveBeenCalled();
    expect(imeEscEv.preventDefault).not.toHaveBeenCalled();
    expect(sent).toHaveLength(3);

    // Normal Ctrl+Alt+Esc releases focus
    const releaseEv = makeSyntheticKeyEvent({
      key: 'Escape',
      code: 'Escape',
      ctrlKey: true,
      altKey: true,
      keyCode: 27,
    });
    harness.onKeyDown(releaseEv);
    expect(onReleaseFocus).toHaveBeenCalledTimes(1);
    expect(releaseEv.preventDefault).toHaveBeenCalledTimes(1);
    expect(releaseEv.stopPropagation).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(3);
  });
});
